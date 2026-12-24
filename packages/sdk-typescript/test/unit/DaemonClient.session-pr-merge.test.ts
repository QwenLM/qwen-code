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

describe('WorkspaceDaemonClient session PR merge & auto-merge', () => {
  it('getSessionPrMergeInfo GETs merge-info and validates response shape', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        isDraft: false,
        title: 'Ship merge controls',
        headSha: 'a'.repeat(40),
        headRefName: 'feat/merge',
        baseRefName: 'main',
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        isMergeQueueEnabled: true,
        allowedMergeMethods: ['squash', 'merge'],
        autoMergeAllowed: true,
        autoMergeRequest: {
          enabledAt: '2026-12-15T12:00:00Z',
          mergeMethod: 'squash',
          enabledBy: 'wenshao',
        },
        viewerLogin: 'wenshao',
        defaultCommitMessages: {
          squash: {
            title: 'Ship merge controls (#42)',
            message: '* commit 1\n\n* commit 2',
            messageTruncated: true,
          },
          merge: {
            title: 'Merge pull request #42 from wenshao/feat/merge',
            message: 'Ship merge controls',
          },
        },
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const info = await client
      .workspaceById('ws-1')
      .getSessionPrMergeInfo('s-1', 42);
    expect(calls[0]).toEqual({
      url: 'http://daemon/workspaces/ws-1/session/s-1/prs/42/merge-info',
      method: 'GET',
      body: null,
    });
    expect(info.allowedMergeMethods).toEqual(['squash', 'merge']);
    expect(info.isMergeQueueEnabled).toBe(true);
    expect(info.autoMergeRequest?.mergeMethod).toBe('squash');
    expect(info.defaultCommitMessages).toEqual({
      squash: {
        title: 'Ship merge controls (#42)',
        message: '* commit 1\n\n* commit 2',
        messageTruncated: true,
      },
      merge: {
        title: 'Merge pull request #42 from wenshao/feat/merge',
        message: 'Ship merge controls',
      },
    });

    const bad = recordingFetch(() =>
      jsonResponse(200, { state: 'open', isDraft: 'no' }),
    );
    await expect(
      new DaemonClient({ baseUrl: 'http://daemon', fetch: bad.fetch })
        .workspaceById('ws-1')
        .getSessionPrMergeInfo('s-1', 42),
    ).rejects.toThrow(/invalid PR merge-info response/i);

    const badDefaultControl = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        isDraft: false,
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        defaultCommitMessages: {
          squash: { title: 'bad\ntitle', message: 'ok' },
        },
      }),
    );
    await expect(
      new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: badDefaultControl.fetch,
      })
        .workspaceById('ws-1')
        .getSessionPrMergeInfo('s-1', 42),
    ).rejects.toThrow(/invalid PR merge-info response/i);

    const badDefaultMsgControl = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        isDraft: false,
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        defaultCommitMessages: {
          squash: { title: 'ok', message: 'bad\u0007bell' },
        },
      }),
    );
    await expect(
      new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: badDefaultMsgControl.fetch,
      })
        .workspaceById('ws-1')
        .getSessionPrMergeInfo('s-1', 42),
    ).rejects.toThrow(/invalid PR merge-info response/i);

    const badDefaultTruncatedType = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        isDraft: false,
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        defaultCommitMessages: {
          squash: { title: 'ok', message: 'ok', messageTruncated: 'yes' },
        },
      }),
    );
    await expect(
      new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: badDefaultTruncatedType.fetch,
      })
        .workspaceById('ws-1')
        .getSessionPrMergeInfo('s-1', 42),
    ).rejects.toThrow(/invalid PR merge-info response/i);

    const badMergeQueueFlag = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        isDraft: false,
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        isMergeQueueEnabled: 'yes',
      }),
    );
    await expect(
      new DaemonClient({
        baseUrl: 'http://daemon',
        fetch: badMergeQueueFlag.fetch,
      })
        .workspaceById('ws-1')
        .getSessionPrMergeInfo('s-1', 42),
    ).rejects.toThrow(/invalid PR merge-info response/i);

    // Exact length boundaries and valid surrogate-pair emoji are accepted.
    const boundaryOk = recordingFetch(() =>
      jsonResponse(200, {
        state: 'open',
        isDraft: false,
        allowedMergeMethods: ['squash'],
        autoMergeAllowed: true,
        autoMergeRequest: null,
        defaultCommitMessages: {
          squash: {
            title: `${'t'.repeat(254)}🚀`,
            message: `${'m'.repeat(3998)}🚀`,
          },
        },
      }),
    );
    const boundaryInfo = await new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: boundaryOk.fetch,
    })
      .workspaceById('ws-1')
      .getSessionPrMergeInfo('s-1', 42);
    expect(boundaryInfo.defaultCommitMessages?.squash?.title?.length).toBe(256);
    expect(boundaryInfo.defaultCommitMessages?.squash?.message?.length).toBe(
      4000,
    );

    // Oversized title/message and bidi/C1/BOM/lone-surrogate payloads are rejected.
    const invalidDefaultCases = [
      { title: 't'.repeat(257), message: 'ok' },
      { title: 'ok', message: 'm'.repeat(4001) },
      { title: 'bad\u202Etitle', message: 'ok' },
      { title: 'ok', message: 'bad\u202Emessage' },
      { title: 'bad\u0085title', message: 'ok' },
      { title: 'ok', message: 'bad\u0085message' },
      { title: '\uFEFFtitle', message: 'ok' },
      { title: 'ok', message: '\uFEFFmessage' },
      { title: 'bad\uD800title', message: 'ok' },
      { title: 'ok', message: 'bad\uD800message' },
    ];
    for (const invalidSquash of invalidDefaultCases) {
      const rejected = recordingFetch(() =>
        jsonResponse(200, {
          state: 'open',
          isDraft: false,
          allowedMergeMethods: ['squash'],
          autoMergeAllowed: true,
          autoMergeRequest: null,
          defaultCommitMessages: { squash: invalidSquash },
        }),
      );
      await expect(
        new DaemonClient({ baseUrl: 'http://daemon', fetch: rejected.fetch })
          .workspaceById('ws-1')
          .getSessionPrMergeInfo('s-1', 42),
      ).rejects.toThrow(/invalid PR merge-info response/i);
    }
  });

  it('mergeSessionPr POSTs method + expectedHeadSha and validates returned PR', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        merged: true,
        method: 'squash',
        sha: 'b'.repeat(40),
        message: 'Pull request merged.',
        pr: {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
          state: 'merged',
        },
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const res = await client.workspaceById('ws-1').mergeSessionPr('s-1', 42, {
      method: 'squash',
      expectedHeadSha: 'a'.repeat(40),
      commitTitle: 'feat: merge',
    });
    expect(calls[0]).toEqual({
      url: 'http://daemon/workspaces/ws-1/session/s-1/prs/42/merge',
      method: 'POST',
      body: JSON.stringify({
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
        commitTitle: 'feat: merge',
      }),
    });
    expect(res.merged).toBe(true);
    expect(res.pr?.state).toBe('merged');

    const wrongPr = recordingFetch(() =>
      jsonResponse(200, {
        merged: true,
        method: 'squash',
        message: 'ok',
        pr: { number: 99, url: 'https://github.com/o/r/pull/99' },
      }),
    );
    await expect(
      new DaemonClient({ baseUrl: 'http://daemon', fetch: wrongPr.fetch })
        .workspaceById('ws-1')
        .mergeSessionPr('s-1', 42, {
          method: 'squash',
          expectedHeadSha: 'a'.repeat(40),
        }),
    ).rejects.toThrow(/invalid PR merge response/i);
  });

  it('enableSessionPrAutoMerge and disableSessionPrAutoMerge hit expected routes and validate payloads', async () => {
    const { fetch, calls } = recordingFetch((call) => {
      if (call.url.endsWith('/auto-merge')) {
        return jsonResponse(200, {
          autoMergeEnabled: true,
          method: 'squash',
          enabledAt: '2026-12-15T12:00:00Z',
        });
      }
      return jsonResponse(200, {
        autoMergeDisabled: true,
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const enabled = await client
      .workspaceById('ws-1')
      .enableSessionPrAutoMerge('s-1', 42, {
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
      });
    expect(enabled).toEqual({
      autoMergeEnabled: true,
      method: 'squash',
      enabledAt: '2026-12-15T12:00:00Z',
    });
    expect(calls[0]).toEqual({
      url: 'http://daemon/workspaces/ws-1/session/s-1/prs/42/auto-merge',
      method: 'POST',
      body: JSON.stringify({
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
      }),
    });

    const disabled = await client
      .workspaceById('ws-1')
      .disableSessionPrAutoMerge('s-1', 42);
    expect(disabled).toEqual({ autoMergeDisabled: true });
    expect(calls[1]).toEqual({
      url: 'http://daemon/workspaces/ws-1/session/s-1/prs/42/auto-merge/disable',
      method: 'POST',
      body: JSON.stringify({}),
    });
  });

  it('passes explicit 60s mutation timeout to merge, enableAutoMerge, and disableAutoMerge', async () => {
    const { fetch } = recordingFetch((call) => {
      if (call.url.endsWith('/merge')) {
        return jsonResponse(200, {
          merged: true,
          method: 'squash',
          message: 'Merged.',
        });
      }
      if (call.url.endsWith('/auto-merge')) {
        return jsonResponse(200, { autoMergeEnabled: true, method: 'squash' });
      }
      return jsonResponse(200, { autoMergeDisabled: true });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const reqSpy = vi.spyOn(client, 'workspaceJsonRequest');

    await client.workspaceById('ws-1').mergeSessionPr('s-1', 42, {
      method: 'squash',
      expectedHeadSha: 'a'.repeat(40),
    });
    await client.workspaceById('ws-1').enableSessionPrAutoMerge('s-1', 42, {
      method: 'squash',
      expectedHeadSha: 'a'.repeat(40),
    });
    await client.workspaceById('ws-1').disableSessionPrAutoMerge('s-1', 42);

    expect(reqSpy).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      '/session/s-1/prs/42/merge',
      expect.any(String),
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
    expect(reqSpy).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      '/session/s-1/prs/42/auto-merge',
      expect.any(String),
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
    expect(reqSpy).toHaveBeenNthCalledWith(
      3,
      expect.anything(),
      '/session/s-1/prs/42/auto-merge/disable',
      expect.any(String),
      expect.objectContaining({ timeoutMs: 60_000 }),
    );
  });
});
