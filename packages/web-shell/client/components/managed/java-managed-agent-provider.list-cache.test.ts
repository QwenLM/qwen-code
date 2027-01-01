import { describe, expect, it, vi } from 'vitest';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import { ManagedPrListTimeout } from './managed-pr-list-timeout';

const row = {
  number: 23,
  title: 'Fix',
  author: 'test',
  headRefName: 'test',
  headSha: 'a'.repeat(40),
  url: 'https://github.com/org/repo/pull/23',
  state: 'open',
  checks: 'passing',
  reviewDecision: null,
  updatedAt: 123,
};
const snapshot = {
  kind: 'ok',
  pullRequests: [row],
  truncated: false,
  limit: 30,
  fetchedAt: 456,
  cacheState: 'stale',
  entryId: 'v1',
  remainingMs: 430000,
};
const timeout = {
  kind: 'revalidationTimeout',
  retainEntryId: 'v1',
  remainingMs: 420000,
  retryAfterMs: 30000,
};
function setup(...responses: unknown[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const result of responses)
    fetch.mockResolvedValueOnce(Response.json(result));
  const provider = createJavaManagedAgentProvider({
    baseUrl: 'https://product.example',
    fetch,
    enableWorkspaceBinding: true,
    productScope: 'tenant:actor',
  });
  return {
    provider,
    list: provider.githubPrs!.listWorkspacePrs,
    requests: () =>
      fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body))),
  };
}
describe('Managed PR list negotiation', () => {
  it('keeps live fallback errors distinct from invalid cache metadata', async () => {
    const { list } = setup(
      { kind: 'not_a_repo' },
      { kind: 'cli_unavailable' },
      { kind: 'failed', message: 'Repository unavailable' },
    );
    const query = { cacheMode: 'prefer' } as const;
    await expect(list('ws', query)).resolves.toMatchObject({
      available: false,
    });
    await expect(list('ws', query)).rejects.toMatchObject({
      body: { code: 'github_cli_unavailable' },
    });
    await expect(list('ws', query)).rejects.toThrow('Repository unavailable');
  });
  it('requires a supported schema version on discovery', async () => {
    const { provider } = setup(
      ...[true, 2, 1].map((githubPrListCache) => ({
        data: [],
        capabilities: { githubPrListCache },
      })),
    );
    for (const enabled of [false, false, true])
      expect(
        (await provider.workspaceBinding!.list({ clientId: 'client' }))
          .githubPrListCache === true,
      ).toBe(enabled);
  });
  it('leaves legacy payloads alone and carries server freshness on negotiated reads', async () => {
    const { list, requests } = setup(
      { kind: 'ok', pullRequests: [] },
      snapshot,
      { ...snapshot, entryId: 'v2', cacheState: 'live' },
    );
    await list('ws', { refresh: true });
    expect(await list('ws', { cacheMode: 'prefer' }, 'sub')).toMatchObject({
      fetchedAt: 456,
      cacheState: 'stale',
      entryId: 'v1',
      remainingMs: 430000,
      pullRequests: [row],
    });
    await list(
      'ws',
      { cacheMode: 'prefer', refresh: true, ifEntryId: 'v1' },
      'sub',
    );
    expect(requests()).toEqual([
      { workspaceId: 'ws' },
      { workspaceId: 'ws', cwdRelative: 'sub', cacheMode: 'prefer' },
      {
        workspaceId: 'ws',
        cwdRelative: 'sub',
        cacheMode: 'prefer',
        refresh: true,
        ifEntryId: 'v1',
      },
    ]);
  });
  it('only authorizes retention for the exact displayed version', async () => {
    const { list, requests } = setup(
      timeout,
      timeout,
      { ...timeout, remainingMs: 0 },
      { ...timeout, pullRequests: [] },
    );
    const params = { cacheMode: 'revalidate' as const, ifEntryId: 'v1' };
    await expect(list('ws', params)).rejects.toEqual(
      new ManagedPrListTimeout('v1', 420000, 30000),
    );
    expect(requests()[0]).toEqual({ workspaceId: 'ws', ...params });
    for (const id of ['other', 'v1', 'v1'])
      await expect(list('ws', { ...params, ifEntryId: id })).rejects.toThrow(
        'Invalid Managed',
      );
  });
  it.each([
    { pullRequests: undefined },
    { remainingMs: 600001 },
    { entryId: '' },
    { cacheState: 'unknown' },
    { pullRequests: [row, row] },
    { pullRequests: [{ ...row, checks: 'unknown' }] },
    { fetchedAt: null },
  ])('rejects invalid metadata or list content', async (bad) => {
    await expect(
      setup({ ...snapshot, ...bad }).list('ws', { cacheMode: 'prefer' }),
    ).rejects.toThrow('Invalid');
  });
  it('validates non-reusable live results against the requested limit while keeping cached results at 30', async () => {
    const liveOf = (limit: number, count = 1) => ({
      kind: 'ok',
      pullRequests: Array.from({ length: count }, (_, i) => ({
        ...row,
        number: i + 1,
        url: `https://github.com/org/repo/pull/${i + 1}`,
      })),
      limit,
      truncated: false,
      fetchedAt: 456,
      cacheState: 'live',
    });
    const { list } = setup(
      liveOf(10, 3),
      liveOf(50, 40),
      liveOf(30, 1),
      { ...snapshot, limit: 50 },
      liveOf(200, 1),
    );
    await expect(
      list('ws', { cacheMode: 'prefer', limit: 10 }),
    ).resolves.toMatchObject({ cacheState: 'live', limit: 10 });
    await expect(
      list('ws', { cacheMode: 'prefer', limit: 50 }),
    ).resolves.toMatchObject({ cacheState: 'live', limit: 50 });
    await expect(
      list('ws', { cacheMode: 'prefer', limit: 50 }),
    ).rejects.toThrow('Invalid Managed GitHub list response');
    await expect(
      list('ws', { cacheMode: 'prefer', limit: 50 }),
    ).rejects.toThrow('Invalid Managed GitHub list response');
    await expect(
      list('ws', { cacheMode: 'prefer', limit: 200 }),
    ).rejects.toThrow('Invalid Managed GitHub list response');
  });
});
