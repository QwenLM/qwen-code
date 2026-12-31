/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import {
  getWorkspaceGitHubPrRetargetInfo,
  retargetWorkspaceGitHubPr,
} from '../../src/daemon/workspace-pr-decision.js';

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

describe('DaemonClient session & workspace PR retarget', () => {
  it('fetches session PR retarget info and posts retarget with expectedBaseRefName', async () => {
    const { fetch, calls } = recordingFetch((call) => {
      if (call.method === 'GET') {
        return jsonResponse(200, {
          state: 'open',
          isDraft: false,
          isCrossRepository: false,
          title: 'Stacked child PR',
          headRefName: 'feat/child',
          baseRefName: 'feat/parent',
          defaultBranch: 'main',
          branches: ['main', 'feat/parent'],
          viewerLogin: 'wenshao',
          viewerCanUpdate: true,
        });
      }
      return jsonResponse(200, {
        retargeted: true,
        previousBaseRefName: 'feat/parent',
        baseRefName: 'main',
        headRefName: 'feat/child',
        pr: {
          number: 102,
          url: 'https://github.com/QwenLM/qwen-code/pull/102',
          state: 'open',
          headRefName: 'feat/child',
          baseRefName: 'main',
        },
      });
    });

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4123',
      fetch,
    });
    const ws = client.workspaceByCwd('/repo');
    const info = await ws.getSessionPrRetargetInfo('sess-1', 102);
    expect(info.defaultBranch).toBe('main');
    expect(info.branches).toEqual(['main', 'feat/parent']);

    const res = await ws.retargetSessionPr('sess-1', 102, {
      baseBranch: 'main',
      expectedBaseRefName: 'feat/parent',
    });
    expect(res.retargeted).toBe(true);
    expect(res.baseRefName).toBe('main');
    expect(res.pr?.baseRefName).toBe('main');

    expect(calls[0]?.url).toContain(
      '/workspaces/%2Frepo/session/sess-1/prs/102/retarget-info',
    );
    expect(calls[1]?.url).toContain(
      '/workspaces/%2Frepo/session/sess-1/prs/102/retarget',
    );
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
      baseBranch: 'main',
      expectedBaseRefName: 'feat/parent',
    });
  });

  it('rejects malformed retarget-info payloads', async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse(200, { state: 'open', isDraft: false, branches: 'bad' }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4123',
      fetch,
    });
    await expect(
      client.workspaceByCwd('/repo').getSessionPrRetargetInfo('sess-1', 102),
    ).rejects.toThrow(/invalid PR retarget-info/i);
  });

  it('rejects malformed retarget success payloads', async () => {
    const bodies = [
      { retargeted: true, previousBaseRefName: 'feat/parent' },
      {
        retargeted: false,
        previousBaseRefName: 'feat/parent',
        baseRefName: 'main',
      },
    ];
    let index = 0;
    const { fetch } = recordingFetch(() => jsonResponse(200, bodies[index++]!));
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4123',
      fetch,
    });

    await expect(
      client.workspaceByCwd('/repo').retargetSessionPr('sess-1', 102, {
        baseBranch: 'main',
        expectedBaseRefName: 'feat/parent',
      }),
    ).rejects.toThrow(/invalid PR retarget response/i);
    await expect(
      retargetWorkspaceGitHubPr(client, '/repo', 102, {
        baseBranch: 'main',
        expectedBaseRefName: 'feat/parent',
      }),
    ).rejects.toThrow(/invalid PR retarget response/i);
  });

  it('calls workspace-scoped GitHub PR retarget routes', async () => {
    const { fetch, calls } = recordingFetch((call) =>
      call.method === 'GET'
        ? jsonResponse(200, {
            state: 'open',
            isDraft: false,
            baseRefName: 'feat/parent',
            defaultBranch: 'main',
            branches: ['main', 'feat/parent'],
          })
        : jsonResponse(200, {
            retargeted: true,
            previousBaseRefName: 'feat/parent',
            baseRefName: 'main',
          }),
    );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4123',
      fetch,
    });

    const info = await getWorkspaceGitHubPrRetargetInfo(client, '/repo', 102, {
      repo: 'QwenLM/qwen-code',
    });
    expect(info.baseRefName).toBe('feat/parent');

    const result = await retargetWorkspaceGitHubPr(
      client,
      '/repo',
      102,
      { baseBranch: 'main', expectedBaseRefName: 'feat/parent' },
      { repo: 'QwenLM/qwen-code' },
    );
    expect(result).toEqual({
      retargeted: true,
      previousBaseRefName: 'feat/parent',
      baseRefName: 'main',
    });
    expect(calls[0]?.url).toContain(
      '/workspaces/%2Frepo/github/prs/102/retarget-info?repo=QwenLM%2Fqwen-code',
    );
    expect(calls[1]?.url).toContain(
      '/workspaces/%2Frepo/github/prs/102/retarget?repo=QwenLM%2Fqwen-code',
    );
  });
});
