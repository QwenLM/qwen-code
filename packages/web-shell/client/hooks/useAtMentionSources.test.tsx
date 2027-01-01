import { describe, expect, it, vi } from 'vitest';
import {
  createFileProvider,
  createBuiltinProviderCache,
  createComposerTagForItem,
  createMcpResourcesProvider,
  createSessionProvider,
  escapeGlobQuery,
  fileReferenceInsertText,
  fileSearchGlobPattern,
  type AtMentionWorkspaceActions,
} from './useAtMentionSources';

function globProvider(
  globWorkspace: AtMentionWorkspaceActions['globWorkspace'],
) {
  const cache = createBuiltinProviderCache();
  return createFileProvider(
    () => ({ globWorkspace }),
    () => '.',
    () => cache,
    'Files',
    '',
    () => null,
  );
}

describe('useAtMentionSources helpers', () => {
  it('only offers saved, active sessions other than the receiving session', async () => {
    const saved = { workspaceCwd: '/project', lastUserPromptAt: '2026-07-03' };
    const provider = createSessionProvider(
      () => ({
        currentSessionId: 'current',
        listSessionReferences: async () => [
          { ...saved, sessionId: 'prior', displayName: 'Research' },
          { ...saved, sessionId: 'current' },
          { ...saved, sessionId: 'archived', isArchived: true },
          { ...saved, sessionId: 'standalone', sourceType: 'standalone' },
          {
            ...saved,
            sessionId: 'voice',
            sourceType: 'default',
            sourceId: 'realtime_voice:call',
          },
          { sessionId: 'empty', workspaceCwd: '/project' },
        ],
      }),
      createBuiltinProviderCache,
      'Sessions',
      '',
    );
    expect(
      await provider.search({
        query: '',
        signal: new AbortController().signal,
      }),
    ).toMatchObject([{ label: 'Research', insertText: '@session:prior ' }]);
  });

  it('restarts an aborted glob lookup without losing its replacement cache', async () => {
    const firstRequest =
      Promise.withResolvers<
        Awaited<
          ReturnType<NonNullable<AtMentionWorkspaceActions['globWorkspace']>>
        >
      >();
    const globWorkspace = vi
      .fn<NonNullable<AtMentionWorkspaceActions['globWorkspace']>>()
      .mockImplementationOnce(() => firstRequest.promise)
      .mockResolvedValue({ matches: ['package.json'] });
    const provider = globProvider(globWorkspace);
    const first = new AbortController();
    const second = new AbortController();
    const stale = provider.search({ query: 'pack', signal: first.signal });
    first.abort();
    const current = provider.search({ query: 'pack', signal: second.signal });
    const settled = Promise.allSettled([stale, current]);

    firstRequest.reject(new DOMException('Aborted', 'AbortError'));
    expect(await settled).toMatchObject([
      { status: 'rejected', reason: { name: 'AbortError' } },
      { status: 'fulfilled', value: [{ label: 'package.json' }] },
    ]);
    second.abort();
    expect(
      await provider.search({
        query: 'pack',
        signal: new AbortController().signal,
      }),
    ).toMatchObject([{ label: 'package.json' }]);
    expect(globWorkspace).toHaveBeenCalledTimes(2);
  });

  it('keeps completed glob results cached after their query is aborted', async () => {
    const globWorkspace = vi
      .fn()
      .mockResolvedValue({ matches: ['package.json'] });
    const provider = globProvider(globWorkspace);
    const first = new AbortController();
    expect(
      await provider.search({ query: 'pack', signal: first.signal }),
    ).toMatchObject([{ label: 'package.json' }]);
    first.abort();
    expect(
      await provider.search({
        query: 'pack',
        signal: new AbortController().signal,
      }),
    ).toMatchObject([{ label: 'package.json' }]);
    expect(globWorkspace).toHaveBeenCalledTimes(1);
  });
  it('skips bundled and runtime-only pool diagnostic MCP rows in @ resource suggestions', async () => {
    const loadMcpStatus = vi.fn().mockResolvedValue({
      servers: [
        {
          kind: 'mcp_server',
          name: 'generated-ui',
          disabled: false,
          configOrigin: 'bundled',
          entryCount: 1,
          transport: 'stdio',
          status: 'ok',
          mcpStatus: 'connected',
        },
        {
          kind: 'mcp_server',
          name: 'pool-only',
          disabled: false,
          configOrigin: 'runtime',
          entryCount: 1,
          transport: 'stdio',
          status: 'ok',
          mcpStatus: 'connected',
        },
        {
          kind: 'mcp_server',
          name: 'configured-pooled',
          disabled: false,
          configOrigin: 'workspace_settings',
          entryCount: 1,
          config: { command: 'node', args: ['server.js'] },
          transport: 'stdio',
          status: 'ok',
          mcpStatus: 'connected',
          resourceCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'configured-extension',
          disabled: false,
          configOrigin: 'extension',
          entryCount: 1,
          transport: 'stdio',
          status: 'ok',
          mcpStatus: 'connected',
          resourceCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'runtime-configured-pooled',
          disabled: false,
          configOrigin: 'runtime',
          entryCount: 1,
          config: { command: 'node', args: ['runtime.js'] },
          transport: 'stdio',
          status: 'ok',
          mcpStatus: 'connected',
          resourceCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'runtime-sdk-unpooled',
          disabled: false,
          configOrigin: 'runtime',
          transport: 'sdk',
          status: 'ok',
          mcpStatus: 'connected',
          resourceCount: 1,
        },
        {
          kind: 'mcp_server',
          name: 'runtime-websocket-pooled',
          disabled: false,
          configOrigin: 'runtime',
          entryCount: 1,
          transport: 'websocket',
          status: 'ok',
          mcpStatus: 'connected',
          resourceCount: 0,
        },
        {
          kind: 'mcp_server',
          name: 'docs',
          disabled: false,
          resourceCount: 2,
          description: 'docs server',
        },
      ],
    });
    const cache = createBuiltinProviderCache();
    const provider = createMcpResourcesProvider(
      () => ({ loadMcpStatus, loadMcpResources: vi.fn() }),
      () => cache,
      'MCP',
      '',
      (count) => `${count} resources`,
    );
    const items = await provider.search({
      query: '',
      signal: new AbortController().signal,
    });
    expect(items.map((item) => item.label)).toEqual([
      'configured-extension',
      'configured-pooled',
      'docs',
      'runtime-configured-pooled',
      'runtime-sdk-unpooled',
      'runtime-websocket-pooled',
    ]);
  });

  it('keeps MCP servers referenceable without a resource-reading action', async () => {
    const loadMcpStatus = vi.fn().mockResolvedValue({
      servers: [
        {
          kind: 'mcp_server',
          name: 'docs team',
          disabled: false,
          resourceCount: 2,
          description: 'Catalog snapshot: partial tools, stale resources',
        },
      ],
    });
    const cache = createBuiltinProviderCache();
    const resources = vi.fn();
    let readResources = false;
    const provider = createMcpResourcesProvider(
      () => ({
        loadMcpStatus,
        ...(readResources ? { loadMcpResources: resources } : {}),
      }),
      () => cache,
      'MCP',
      '',
      (count) => `${count} resources`,
    );
    const request = { query: '', signal: new AbortController().signal };
    expect(await provider.search(request)).toMatchObject([
      {
        kind: 'insert',
        insertText: '@mcp:docs\\ team ',
        description: 'Catalog snapshot: partial tools, stale resources',
      },
    ]);
    readResources = true;
    expect(await provider.search(request)).toMatchObject([
      {
        kind: 'mcp-server',
        serverName: 'docs team',
        description: '2 resources',
      },
    ]);
    expect(resources).not.toHaveBeenCalled();
  });

  it('escapes glob metacharacters and folds letters into case-insensitive classes', () => {
    expect(escapeGlobQuery('a*b?')).toBe('[aA]\\*[bB]\\?');
    expect(escapeGlobQuery('')).toBe('');
  });

  it('builds a **/*<escaped>* pattern and strips a leading ./', () => {
    expect(fileSearchGlobPattern('')).toBe('**/*');
    expect(fileSearchGlobPattern('./src/foo')).toBe(
      '**/*[sS][rR][cC]/[fF][oO][oO]*',
    );
  });

  it('produces an @-prefixed, trailing-space file reference insert', () => {
    expect(fileReferenceInsertText('a/b c.txt')).toBe('@a/b\\ c.txt ');
  });
  it('keeps Managed file-only actions scoped and preserves unsanitized paths in selection metadata', async () => {
    const actions = {
      filesOnly: true,
      listDirectory: vi.fn(async () => ({
        kind: 'list' as const,
        path: '.',
        entries: [{ name: 'a  b.ts', kind: 'file' as const, ignored: false }],
        truncated: false,
      })),
      searchWorkspaceFiles: vi.fn(async () => ['nested/a  b.ts']),
    };
    const cache = createBuiltinProviderCache();
    const provider = createFileProvider(
      () => actions,
      () => '.',
      () => cache,
      'files',
      'files',
      () => null,
      true,
    );
    const signal = new AbortController().signal;
    const listing = await provider.search({ query: '', signal });
    expect(listing).toHaveLength(1);
    expect(
      createComposerTagForItem('files', listing[0]!, listing[0]!.insertText!),
    ).toMatchObject({ metadata: { filePath: 'a  b.ts', fileKind: 'file' } });
    const results = await provider.search({ query: 'a  b', signal });
    expect(actions.searchWorkspaceFiles).toHaveBeenCalledWith('a  b', signal);
    expect(results[0]).toMatchObject({ targetPath: 'nested/a  b.ts' });
  });
});
