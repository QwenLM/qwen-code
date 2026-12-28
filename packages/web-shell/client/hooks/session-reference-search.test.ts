import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionSearchStreamEvent,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { createSessionReferenceSearch } from './session-reference-search';
import {
  createBuiltinProviderCache,
  createSessionProvider,
} from './useAtMentionSources';

const workspace = (id: string): DaemonWorkspaceCapability => ({
  id,
  cwd: `/${id}/app`,
  trusted: true,
  primary: id === 'a',
  crossWorkspaceSessionReferences: true,
});
const a = workspace('a');
const b = workspace('b');
const c = workspace('c');
const features = ['session_references', 'session_search_stream'];
const hit = (workspaceCwd: string, sessionId: string) => ({
  v: 1 as const,
  type: 'metadata_hits' as const,
  workspaceCwd,
  session: {
    workspaceCwd,
    sessionId,
    displayName: 'Build report',
    lastUserPromptAt: '2026-12-01T00:00:00Z',
  },
});

function picker(
  workspaces: DaemonWorkspaceCapability[],
  events: DaemonSessionSearchStreamEvent[],
) {
  const searchSessionsStream = vi.fn(async function* () {
    yield* events;
  });
  const listSessionReferences = vi.fn(async () => [
    hit(b.cwd, 'local').session,
  ]);
  const search = createSessionReferenceSearch(
    { searchSessionsStream },
    { features, workspaces },
    b.cwd,
  );
  const cache = createBuiltinProviderCache();
  const provider = createSessionProvider(
    () => ({ listSessionReferences, ...search, currentSessionId: 'current' }),
    () => cache,
    'Sessions',
    '',
  );
  return { provider, searchSessionsStream, listSessionReferences, search };
}

describe('session reference search', () => {
  it('scopes queries to eligible workspaces with the receiving pane first', async () => {
    const { provider, searchSessionsStream, listSessionReferences } = picker(
      [
        a,
        b,
        { ...workspace('secret'), trusted: false },
        { ...workspace('live'), kind: 'live' },
        { ...workspace('remote'), ssh: { host: 'host', directory: '/' } },
        { ...workspace('old'), crossWorkspaceSessionReferences: undefined },
      ],
      [
        hit(a.cwd, 'foreign'),
        hit('/secret/app', 'hidden'),
        hit(b.cwd, 'current'),
        hit(b.cwd, 'local'),
        { type: 'done', v: 1 },
      ],
    );
    const signal = new AbortController().signal;
    const rows = await provider.search({ query: 'Build\\ report', signal });
    expect(searchSessionsStream).toHaveBeenCalledWith(
      {
        q: 'Build report',
        workspaces: ['b', 'a'],
        referencesOnly: true,
        maxResults: 20,
      },
      { signal },
    );
    expect(rows).toMatchObject([
      { description: 'app (b) · local' },
      {
        description: 'app (a) · foreign',
        composerTag: { value: 'Build report', serialized: '@session:foreign' },
      },
    ]);
    expect(listSessionReferences).not.toHaveBeenCalled();
  });

  it('keeps later workspaces visible under the menu limit and drops retired sources', async () => {
    const full = (cwd: string) =>
      Array.from({ length: 20 }, (_, i) => hit(cwd, cwd + i));
    const { provider } = picker(
      [a, b, c, workspace('d'), workspace('e')],
      [
        ...full(a.cwd),
        ...full(b.cwd),
        ...full(c.cwd),
        hit('/e/app', 'last'),
        hit('/d/app', 'retired'),
        {
          v: 1,
          type: 'workspace_done',
          workspaceCwd: '/d/app',
          error: { code: 'workspace_unavailable', message: 'Replaced' },
        },
        { type: 'done', v: 1 },
      ],
    );
    const results = await provider.search({
      query: '',
      signal: new AbortController().signal,
    });
    expect(results).toHaveLength(50);
    expect(results.slice(20, 23).map((item) => item.id)).toEqual([
      '/a/app0',
      '/c/app0',
      'last',
    ]);
    expect(results.some((item) => item.id === 'retired')).toBe(false);
  });

  it('keeps the cached local picker on older daemons and in a single workspace', async () => {
    for (const sources of [
      [b],
      [a, { ...b, crossWorkspaceSessionReferences: undefined }],
    ]) {
      const { provider, searchSessionsStream, listSessionReferences } = picker(
        sources,
        [],
      );
      const signal = new AbortController().signal;
      expect(await provider.search({ query: 'build', signal })).toMatchObject([
        { id: 'local' },
      ]);
      expect(await provider.search({ query: 'missing', signal })).toEqual([]);
      expect(searchSessionsStream).not.toHaveBeenCalled();
      expect(listSessionReferences).toHaveBeenCalledOnce();
    }
  });

  it('does not show foreign results after the receiving workspace loses access', async () => {
    const { provider } = picker(
      [a, b],
      [
        {
          type: 'start',
          v: 1,
          totalWorkspaces: 1,
          workspaces: [{ workspaceCwd: a.cwd }],
        },
        hit(a.cwd, 'foreign'),
        { type: 'done', v: 1 },
      ],
    );
    expect(
      await provider.search({
        query: '',
        signal: new AbortController().signal,
      }),
    ).toEqual([]);
  });

  it('searches a literal session query even with a partial catalog', async () => {
    const { provider, searchSessionsStream } = picker(
      [a, b],
      [
        hit(a.cwd, 'session-id'),
        {
          type: 'workspace_done',
          v: 1,
          workspaceCwd: a.cwd,
          error: { code: 'session_search_incomplete', message: 'Partial' },
        },
        { type: 'done', v: 1 },
      ],
    );
    const signal = new AbortController().signal;
    expect(await provider.search({ query: 'session', signal })).toMatchObject([
      { id: 'session-id' },
    ]);
    expect(searchSessionsStream).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'session' }),
      { signal },
    );
  });

  it('falls back locally on a broken stream but never on cancellation', async () => {
    const { provider, listSessionReferences } = picker(
      [a, b],
      [hit(a.cwd, 'incomplete')],
    );
    const controller = new AbortController();
    const cancelled = provider.search({ query: '', signal: controller.signal });
    controller.abort();
    expect(await cancelled).toEqual([]);
    expect(listSessionReferences).not.toHaveBeenCalled();
    expect(
      await provider.search({
        query: '',
        signal: new AbortController().signal,
      }),
    ).toMatchObject([{ id: 'local' }]);
  });

  it('invalidates the menu when a source loses trust or is replaced', () => {
    const key = (source: DaemonWorkspaceCapability) =>
      picker([a, b, source], []).search?.scopeKey;
    expect(key(c)).not.toBe(key({ ...c, trusted: false }));
    expect(key(c)).not.toBe(key({ ...c, workspaceGeneration: 'replacement' }));
  });
});
