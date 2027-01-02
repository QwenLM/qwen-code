/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  generateWelcomeSuggestions,
  readWelcomeSuggestions,
  refreshWelcomeSuggestions,
  welcomeSuggestionsKey,
} from './welcome-suggestions';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('welcome suggestion refresh', () => {
  async function expectHostContextTimeout() {
    vi.useFakeTimers();
    const workspace = { id: 'ws-a', cwd: '/a' };
    const suggestion = { title: 'Follow up', prompt: 'Investigate the result' };
    const generationRequests: unknown[] = [];
    const restFetch: typeof fetch = async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input)
        .pathname;
      switch (path) {
        case '/capabilities':
          return Response.json({
            v: 1,
            mode: 'acp',
            features: [
              'workspace_generation_options',
              'session_last_user_prompt_sort',
            ],
            modelServices: [],
            workspaces: [{ ...workspace, primary: true, trusted: true }],
          });
        case '/sessions/catalog':
          return Response.json({
            workspaces: [
              {
                workspace: workspace.id,
                workspaceId: workspace.id,
                cwd: workspace.cwd,
                sessions: [
                  {
                    sessionId: 'task',
                    workspaceCwd: workspace.cwd,
                    displayName: 'Recent task',
                    lastUserPromptAt: '2026-12-01T20:00:00.000Z',
                  },
                ],
              },
            ],
          });
        case '/workspace/generate': {
          generationRequests.push(JSON.parse(String(init?.body)));
          const events = [
            { type: 'delta', seq: 0, text: JSON.stringify([suggestion]) },
            { type: 'done', modelSource: 'fast', model: 'fixture-fast' },
          ];
          return new Response(
            events
              .map(
                (event) =>
                  `data: ${JSON.stringify({ v: 1, requestId: 'fixture', ...event })}\n\n`,
              )
              .join(''),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        default:
          return new Response(null, { status: 404 });
      }
    };
    const getContext = vi.fn(
      (_workspace: typeof workspace, _signal: AbortSignal) =>
        new Promise<string>(() => {}),
    );
    const result = generateWelcomeSuggestions({
      baseUrl: 'http://daemon.test',
      restFetch,
      workspace,
      getContext,
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(getContext).toHaveBeenCalledWith(workspace, expect.any(AbortSignal));
    expect(generationRequests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual([suggestion]);
    expect(getContext.mock.calls[0]?.[1].aborted).toBe(true);
    expect(generationRequests).toEqual([
      {
        workspaceId: workspace.id,
        modelPolicy: 'fast-only',
        prompt: expect.stringContaining('"title":"Recent task"'),
      },
    ]);
    expect(generationRequests[0]).toMatchObject({
      prompt: expect.not.stringContaining('hostContext'),
    });
  }

  it(
    'uses the workspace task summary when host context does not settle',
    expectHostContextTimeout,
  );

  it('still refreshes after the context deadline without AbortSignal.any', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!;
    onTestFinished(() => {
      Object.defineProperty(AbortSignal, 'any', descriptor);
    });
    Reflect.deleteProperty(AbortSignal, 'any');
    await expectHostContextTimeout();
  });

  it.each([
    ['untrusted', { trusted: false }],
    ['live', { trusted: true, kind: 'live' }],
  ])(
    'does not read context or tasks from a %s workspace',
    async (_name, registration) => {
      const workspace = { id: 'ws-a', cwd: '/a' };
      const restFetch = vi.fn<typeof fetch>(async () =>
        Response.json({
          v: 1,
          mode: 'acp',
          features: ['workspace_generation_options'],
          modelServices: [],
          workspaces: [{ ...workspace, primary: true, ...registration }],
        }),
      );
      const getContext = vi.fn();
      await expect(
        generateWelcomeSuggestions({
          baseUrl: 'http://daemon.test',
          restFetch,
          workspace,
          getContext,
        }),
      ).resolves.toBeUndefined();
      expect(restFetch.mock.calls).toEqual([
        ['http://daemon.test/capabilities', expect.anything()],
      ]);
      expect(getContext).not.toHaveBeenCalled();
    },
  );

  it('ignores a notModified catalog member instead of generating from an empty page', async () => {
    const workspace = { id: 'ws-a', cwd: '/a' };
    const restFetch = vi.fn<typeof fetch>(async (input) => {
      const path = new URL(input instanceof Request ? input.url : input)
        .pathname;
      if (path === '/capabilities') {
        return Response.json({
          v: 1,
          mode: 'acp',
          features: [
            'workspace_generation_options',
            'session_last_user_prompt_sort',
          ],
          modelServices: [],
          workspaces: [{ ...workspace, primary: true, trusted: true }],
        });
      }
      if (path === '/sessions/catalog') {
        return Response.json({
          workspaces: [
            {
              workspace: workspace.id,
              workspaceId: workspace.id,
              cwd: workspace.cwd,
              ok: true,
              status: 304,
              notModified: true,
              etag: 'W/"sl-1"',
              // A protocol-violating daemon may tag notModified yet still send
              // a sessions array; the notModified clause must reject it on its
              // own rather than relying on the missing-sessions sibling.
              sessions: [],
            },
          ],
        });
      }
      throw new Error(`unexpected fetch ${path}`);
    });
    const getContext = vi.fn(async () => 'context');
    await expect(
      generateWelcomeSuggestions({
        baseUrl: 'http://daemon.test',
        restFetch,
        workspace,
        getContext,
      }),
    ).resolves.toBeUndefined();
    expect(
      restFetch.mock.calls.some(([input]) =>
        String(input).includes('/workspace/generate'),
      ),
    ).toBe(false);
  });

  it('keeps separate daemon caches and coalesces refreshes without session storage', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('Storage disabled');
      },
      setItem: () => {
        throw new Error('Storage disabled');
      },
    });
    const firstKey = welcomeSuggestionsKey(
      'http://daemon-a.test/',
      'ws-a',
      'account',
    );
    const secondKey = welcomeSuggestionsKey(
      'http://daemon-b.test',
      'ws-a',
      'account',
    );
    const first = vi.fn(async () => [{ title: 'A', prompt: 'Prompt A' }]);
    const second = vi.fn(async () => []);

    const pending = refreshWelcomeSuggestions(firstKey, first);
    expect(refreshWelcomeSuggestions(firstKey, second)).toBe(pending);
    await Promise.all([pending, refreshWelcomeSuggestions(secondKey, second)]);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(readWelcomeSuggestions(firstKey)?.suggestions).toEqual([
      { title: 'A', prompt: 'Prompt A' },
    ]);
    expect(readWelcomeSuggestions(secondKey)?.suggestions).toEqual([]);
    await refreshWelcomeSuggestions(secondKey, first);
    expect(first).toHaveBeenCalledTimes(1);
    expect(
      welcomeSuggestionsKey('http://daemon-a.test', 'ws-a', 'account'),
    ).toBe(firstKey);
  });
});
