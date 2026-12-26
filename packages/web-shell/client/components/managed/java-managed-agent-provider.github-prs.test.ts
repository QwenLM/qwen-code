/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { parsePrsLoadError } from '../dialogs/GitHubPrsToolbar';

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createJavaManagedAgentProvider.githubPrs', () => {
  it('forwards cwdRelative and query filters on listWorkspacePrs and maps ok/not_a_repo/error kinds', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          kind: 'ok',
          pullRequests: [
            {
              number: 12,
              url: 'https://github.com/org/repo/pull/12',
              title: 'Fix',
              state: 'OPEN',
              isDraft: false,
              headRefName: 'fix/12',
              baseRefName: 'main',
              createdAt: '2026-12-20T00:00:00Z',
              updatedAt: '2026-12-20T01:00:00Z',
              author: { login: 'alice' },
            },
          ],
          truncated: true,
          limit: 10,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ kind: 'not_a_repo' }))
      .mockResolvedValueOnce(
        jsonResponse({ kind: 'cli_unavailable', message: 'gh missing' }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ kind: 'failed', message: 'rate limited' }),
      );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const api = provider.githubPrs!;

    const ok = await api.listWorkspacePrs(
      'ws-1',
      { state: 'merged', author: 'alice', search: 'fix', limit: 10 },
      'apps/web',
    );
    expect(ok).toMatchObject({
      available: true,
      workspaceCwd: 'ws-1',
      truncated: true,
      limit: 10,
    });
    expect(ok.pullRequests).toHaveLength(1);
    const firstBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(firstBody).toEqual({
      workspaceId: 'ws-1',
      cwdRelative: 'apps/web',
      state: 'merged',
      author: 'alice',
      search: 'fix',
      limit: 10,
    });

    const notRepo = await api.listWorkspacePrs('ws-1');
    expect(notRepo).toMatchObject({ available: false, pullRequests: [] });

    await expect(api.listWorkspacePrs('ws-1')).rejects.toMatchObject({
      body: { code: 'github_cli_unavailable', error: 'gh missing' },
    });
    await expect(api.listWorkspacePrs('ws-1')).rejects.toMatchObject({
      body: { code: 'github_prs_failed', error: 'rate limited' },
    });
  });

  it('preserves HTTP 409 github_credential_required message on error.body for parsePrsLoadError', async () => {
    const serverMessage =
      'GitHub token is not configured for this Workspace. Configure a token first.';
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
      jsonResponse(
        {
          error: {
            code: 'github_credential_required',
            message: serverMessage,
          },
        },
        409,
      ),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const api = provider.githubPrs!;

    let caughtList: unknown;
    try {
      await api.listWorkspacePrs('ws-1');
    } catch (err) {
      caughtList = err;
    }
    expect(parsePrsLoadError(caughtList)).toEqual({
      kind: 'failed',
      detail: serverMessage,
    });

    let caughtFiles: unknown;
    try {
      await api.listWorkspacePrFiles('ws-1', 42);
    } catch (err) {
      caughtFiles = err;
    }
    expect(parsePrsLoadError(caughtFiles)).toEqual({
      kind: 'failed',
      detail: serverMessage,
    });
  });

  it('keeps the generic localized failure when an HTTP error carries no server message', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('<html>Bad Gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const api = provider.githubPrs!;

    let caught: unknown;
    try {
      await api.listWorkspacePrs('ws-1');
    } catch (err) {
      caught = err;
    }
    expect(parsePrsLoadError(caught)).toEqual({ kind: 'failed' });
    expect((caught as { body?: unknown }).body).toEqual({ code: 'http_502' });
  });

  it('maps listWorkspacePrFiles ok/error and forwards bindSessionPr payload', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          kind: 'ok',
          headSha: 'abc1234',
          files: [{ path: 'src/a.ts', additions: 3, deletions: 1 }],
          hiddenCount: 0,
          additions: 3,
          deletions: 1,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ kind: 'cli_unavailable', message: 'no gh' }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          sessionId: 'sess-1',
          prs: [
            {
              number: 42,
              url: 'https://github.com/org/repo/pull/42',
              state: 'open',
            },
          ],
        }),
      );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'https://product.example',
      fetch: fetchImpl,
    });
    const api = provider.githubPrs!;

    const files = await api.listWorkspacePrFiles(
      'ws-1',
      42,
      undefined,
      'packages/core',
    );
    expect(files).toMatchObject({
      available: true,
      headSha: 'abc1234',
      hiddenCount: 0,
      additions: 3,
      deletions: 1,
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      workspaceId: 'ws-1',
      cwdRelative: 'packages/core',
      number: 42,
    });

    await expect(api.listWorkspacePrFiles('ws-1', 42)).rejects.toMatchObject({
      body: { code: 'github_cli_unavailable', error: 'no gh' },
    });

    const bound = await api.bindSessionPr(
      { sessionId: 'sess-1', ref: '#42', role: 'author' },
      { clientId: 'c1' },
    );
    expect(bound.sessionId).toBe('sess-1');
    expect(bound.prs).toHaveLength(1);
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toEqual({
      sessionId: 'sess-1',
      ref: '#42',
      role: 'author',
    });
  });
});
