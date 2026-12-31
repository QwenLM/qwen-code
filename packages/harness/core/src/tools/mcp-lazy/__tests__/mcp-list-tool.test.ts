/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolSearchIndex } from '../../../codemode/tool-search.js';
import { ENV_MAX_MCP_DESCRIPTION_LENGTH } from '../../../config/brand.js';
import {
  DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH,
  MCP_INSTRUCTIONS_TRUNCATION_SUFFIX,
} from '../../../mcp/mcp-instructions-budget.js';
import { McpListTool } from '../mcp-list-tool.js';
import { McpGetTool } from '../mcp-get-tool.js';

function fakeEntry(
  qualifiedName: string,
  description = '',
  source: 'client' | 'sdk' | 'auth' = 'client',
): {
  qualifiedName: string;
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: unknown;
  tool: unknown;
  source: 'client' | 'sdk' | 'auth';
  alwaysLoad: boolean;
} {
  const [, server, tool] = qualifiedName.split('__');
  return {
    qualifiedName,
    serverName: server,
    toolName: tool,
    description,
    inputSchema: { type: 'object', properties: {} },
    tool: { name: qualifiedName, transportType: 'stdio' },
    source,
    alwaysLoad: false,
  };
}

function makeFakeConfig(entries: Array<ReturnType<typeof fakeEntry>>): {
  getSessionMcpManager: () => {
    getLazyDiscoveredMcpTools: () => unknown[];
    getLazyDiscoveredMcpToolByQualifiedName: (
      name: string,
    ) => ReturnType<typeof fakeEntry> | undefined;
  };
  getSessionId: () => string;
} {
  return {
    getSessionMcpManager: () => ({
      getLazyDiscoveredMcpTools: () =>
        entries.filter((entry) => !entry.alwaysLoad),
      getLazyDiscoveredMcpToolByQualifiedName: (name: string) =>
        entries.find(
          (entry) => !entry.alwaysLoad && entry.qualifiedName === name,
        ),
    }),
    getSessionId: () => 'session-1',
  };
}

describe('mcp_list tool', () => {
  it.each([0, 3])('captures the exact %s returned tools only in the invocation raw record', async (count) => {
    const config = makeFakeConfig(Array.from({ length: count }, (_, i) => fakeEntry(`mcp__server__tool${i}`))) as never;
    const rawRecord = {};
    const result = await new McpListTool(config).build({}).executeWithContext!({
      signal: new AbortController().signal,
      extensionExecutionRawRecord: rawRecord,
    });
    expect(rawRecord).toMatchObject({ mcpListResultCount: count, mcpOperation: 'list' });
    expect(result.data).not.toHaveProperty('mcp_list_result_count');
  });
  it('returns all tools when called without a keyword', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the 7-day forecast'),
      fakeEntry('mcp__db__query', 'Run a SQL query'),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool.build({}).execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.total).toBe(2);
    expect(json.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'mcp__db__query',
      'mcp__weather__forecast',
    ]);
    // Description omitted by default
    expect(json.tools[0]).not.toHaveProperty('description');
    expect(result.data).toMatchObject({
      mcp_operation: 'list',
      mcp_invocation_path: 'lazy',
      mcp_operation_outcome: 'success',
      mcp_list_keyword_used: false,
      mcp_list_include_description: false,
      mcp_list_result_count_bucket: '2_5',
    });
  });

  it('ranks keyword matches against names and descriptions', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the 7-day forecast'),
      fakeEntry('mcp__db__query', 'Run a SQL query'),
      fakeEntry('mcp__notes__search', 'search notes by keyword'),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool
      .build({ keyword: 'SEARCH' })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.total).toBe(1);
    expect(json.tools[0].name).toBe('mcp__notes__search');
    expect(result.data).toMatchObject({
      mcp_list_keyword_used: true,
      mcp_list_result_count_bucket: '1',
    });
    expect(result.data).not.toHaveProperty('keyword');
  });

  it('ranks multi-word queries, honors limit and lists a whole server', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__github__create_issue', 'Open a new ticket'),
      fakeEntry('mcp__github__get_file', 'Read repository contents'),
      fakeEntry('mcp__docs__search', 'Search issue trackers and docs'),
    ]) as never;
    const list = async (params: Record<string, unknown>) =>
      JSON.parse(
        (await new McpListTool(config).build(params).execute(
          new AbortController().signal,
        )).llmContent as string,
      ).tools.map((t: { name: string }) => t.name);
    expect(await list({ keyword: 'github issue', limit: 1 })).toEqual([
      'mcp__github__create_issue',
    ]);
    expect(await list({ server: 'GitHub' })).toEqual([
      'mcp__github__create_issue',
      'mcp__github__get_file',
    ]);
    expect(await list({ server: 'mcp__docs', keyword: 'issue' })).toEqual([
      'mcp__docs__search',
    ]);
  });

  it.each([{}, { keyword: 'lookup revision' }])(
    'keeps similarly spelled MCP servers separate when listing with %j',
    async (params) => {
      const config = makeFakeConfig([
        fakeEntry('mcp__atlas_docs__lookup_revision'),
        fakeEntry('mcp__atlas-docs__lookup_revision'),
      ]) as never;
      const tool = new McpListTool(config);
      const list = async (server: string) => {
        const result = await tool.build({ server, ...params }).execute(new AbortController().signal);
        return JSON.parse(result.llmContent as string).tools;
      };
      expect(await list('atlas-docs')).toEqual([{ name: 'mcp__atlas-docs__lookup_revision' }]);
      expect(await list('mcp__atlas_docs')).toEqual([{ name: 'mcp__atlas_docs__lookup_revision' }]);
      expect(await list('ATLAS-DOCS')).toEqual([]);
    },
  );

  it('reuses its search index until the reachable tools change', async () => {
    const entries = [
      fakeEntry('mcp__github__create_issue', 'Open a new ticket'),
      fakeEntry('mcp__docs__search', 'Search pages'),
    ];
    let current = entries;
    const manager = {
      getLazyDiscoveredMcpTools: () => current,
      getLazyDiscoveredMcpToolByQualifiedName: () => undefined,
    };
    const config = {
      getSessionMcpManager: () => manager,
      getSessionId: () => 'session-1',
    } as never;
    const search = vi.spyOn(ToolSearchIndex.prototype, 'search');
    const list = () =>
      new McpListTool(config)
        .build({ keyword: 'issue' })
        .execute(new AbortController().signal);
    await list();
    current = [...entries];
    await list();
    current = [entries[0]!, fakeEntry('mcp__docs__search', 'Search pages')];
    await list();
    const [first, second, third] = search.mock.contexts;
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    search.mockRestore();
  });

  it('classifies a successful list with no matches as an empty result', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the forecast'),
    ]) as never;
    const result = await new McpListTool(config)
      .build({ keyword: 'database' })
      .execute(new AbortController().signal);

    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'empty_result',
      mcp_list_result_count_bucket: '0',
      mcp_list_keyword_used: true,
    });
  });

  it('includeDescription returns description field', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the 7-day forecast'),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool
      .build({ includeDescription: true })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.tools[0]).toEqual({
      name: 'mcp__weather__forecast',
      description: 'Get the 7-day forecast',
    });
  });

  it('returns empty list when manager is missing', async () => {
    const config = {
      getSessionMcpManager: () => undefined,
    } as never;
    const tool = new McpListTool(config);
    const result = await tool.build({}).execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json).toEqual({ tools: [], total: 0 });
    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'manager_unavailable',
      mcp_list_result_count_bucket: '0',
    });
  });

  it('lists OAuth `authenticate` pseudo-tools alongside real MCP tools', async () => {
    // Lazy mode strips top-level `mcp__server__authenticate` tools from the
    // registry so the model only sees ONE invocation channel. The auth tool
    // MUST surface through mcp_list, otherwise the model can't discover that
    // a server needs OAuth — there's no other path to find it.
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast', 'Get the forecast', 'client'),
      fakeEntry(
        'mcp__coop__authenticate',
        'The `coop` MCP server requires authentication.',
        'auth',
      ),
    ]) as never;
    const tool = new McpListTool(config);
    const result = await tool.build({}).execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.total).toBe(2);
    expect(json.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'mcp__coop__authenticate',
      'mcp__weather__forecast',
    ]);
  });
});

describe('mcp_get tool', () => {
  it('returns the full tool metadata for a known qualified name', async () => {
    const entries = [fakeEntry('mcp__weather__forecast', 'Get forecast')];
    const config = makeFakeConfig(entries) as never;
    const tool = new McpGetTool(config);
    const result = await tool
      .build({ toolName: 'mcp__weather__forecast' })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json).toEqual({
      name: 'mcp__weather__forecast',
      description: 'Get forecast',
      inputSchema: { type: 'object', properties: {} },
      serverName: 'weather',
      originalName: 'forecast',
    });
    expect(result.data).toMatchObject({
      mcp_operation: 'get',
      mcp_invocation_path: 'lazy',
      mcp_operation_outcome: 'success',
      mcp_target_tool_name: 'mcp__weather__forecast',
      mcp_server_name: 'weather',
      mcp_transport: 'stdio',
    });
  });

  it('reports an error and suggestions when the tool is unknown', async () => {
    const config = makeFakeConfig([
      fakeEntry('mcp__weather__forecast'),
      fakeEntry('mcp__weather__current'),
    ]) as never;
    const tool = new McpGetTool(config);
    const result = await tool
      .build({ toolName: 'mcp__weather__forecasty' })
      .execute(new AbortController().signal);
    expect(result.llmContent).toContain('not found');
    expect(result.data).toMatchObject({
      mcp_operation_outcome: 'target_not_found',
      mcp_target_tool_name: 'mcp__weather__forecasty',
    });
  });

  it('rejects empty toolName at build time', () => {
    const config = makeFakeConfig([]) as never;
    const tool = new McpGetTool(config);
    expect(() => tool.build({ toolName: '' })).toThrow(/toolName/);
  });

  it('returns the OAuth pseudo-tool schema when asked for an `authenticate` entry', async () => {
    // The auth pseudo-tool has an empty params schema by design (no inputs
    // needed to kick off OAuth). The model relies on mcp_get returning a
    // valid `{ type: 'object', properties: {} }` so it knows to call
    // mcp_call with `arguments: {}`.
    const entries = [
      fakeEntry(
        'mcp__coop__authenticate',
        'Call this tool to start the OAuth flow.',
        'auth',
      ),
    ];
    const config = makeFakeConfig(entries) as never;
    const tool = new McpGetTool(config);
    const result = await tool
      .build({ toolName: 'mcp__coop__authenticate' })
      .execute(new AbortController().signal);
    const json = JSON.parse(result.llmContent as string);
    expect(json.name).toBe('mcp__coop__authenticate');
    expect(json.serverName).toBe('coop');
    expect(json.originalName).toBe('authenticate');
    expect(json.inputSchema).toEqual({ type: 'object', properties: {} });
  });

  it('indexes server metadata and typo suggestions for natively declared alwaysLoad tools via meta-callable surface', async () => {
    const pinned = {
      ...fakeEntry('mcp__ctx__SearchWorkspace', 'Workspace retrieval'),
      alwaysLoad: true,
    };
    const manager = {
      getLazyDiscoveredMcpTools: () => [],
      getLazyMcpServerSnapshot: () => [],
      getMetaCallableMcpTools: () => [pinned],
      getMetaCallableMcpServerSnapshot: () => [
        {
          serverName: 'ctx',
          toolNames: ['mcp__ctx__SearchWorkspace'],
          description: 'Semantic repository index',
        },
      ],
      getLazyDiscoveredMcpToolByQualifiedName: (name: string) =>
        name === pinned.qualifiedName ? pinned : undefined,
    };
    const config = {
      getSessionMcpManager: () => manager,
      getSessionId: () => 'session-meta-compat',
    } as never;

    const listRes = await new McpListTool(config)
      .build({ keyword: 'Semantic' })
      .execute(new AbortController().signal);
    expect(JSON.parse(listRes.llmContent as string).tools).toEqual([
      { name: 'mcp__ctx__SearchWorkspace' },
    ]);

    const getTypoRes = await new McpGetTool(config)
      .build({ toolName: 'mcp__ctx__SearchWorkspac' })
      .execute(new AbortController().signal);
    expect(getTypoRes.llmContent).toContain('mcp__ctx__SearchWorkspace');
  });

  describe('dynamic MCP tool description truncation', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('keeps descriptions up to 16384 chars, truncates beyond 16384 while indexing full text, and respects env override', async () => {
      vi.stubEnv(ENV_MAX_MCP_DESCRIPTION_LENGTH, '');
      const mediumDesc = 'M'.repeat(6_000);
      const hugeDesc = `${'H'.repeat(19_000)} tailneedle`;
      const config = makeFakeConfig([
        fakeEntry('mcp__docs__medium', mediumDesc),
        fakeEntry('mcp__docs__huge', hugeDesc),
      ]) as never;

      // 6,000 chars (>4,096 upfront cap, <=16,384 dynamic cap) stays intact in mcp_get
      const mediumGet = JSON.parse(
        (
          await new McpGetTool(config)
            .build({ toolName: 'mcp__docs__medium' })
            .execute(new AbortController().signal)
        ).llmContent as string,
      );
      expect(mediumGet.description).toBe(mediumDesc);

      // >16,384 chars is capped in mcp_get & mcp_list(includeDescription), yet tail keyword remains searchable
      const hugeGet = JSON.parse(
        (
          await new McpGetTool(config)
            .build({ toolName: 'mcp__docs__huge' })
            .execute(new AbortController().signal)
        ).llmContent as string,
      );
      expect(hugeGet.description.length).toBeLessThanOrEqual(
        DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH,
      );
      expect(
        hugeGet.description.endsWith(MCP_INSTRUCTIONS_TRUNCATION_SUFFIX),
      ).toBe(true);

      const searchList = JSON.parse(
        (
          await new McpListTool(config)
            .build({ keyword: 'tailneedle', includeDescription: true })
            .execute(new AbortController().signal)
        ).llmContent as string,
      );
      expect(searchList.tools).toHaveLength(1);
      expect(searchList.tools[0].name).toBe('mcp__docs__huge');
      expect(searchList.tools[0].description.length).toBeLessThanOrEqual(
        DEFAULT_MAX_MCP_DYNAMIC_DESCRIPTION_LENGTH,
      );

      // Env override replaces the 16,384 dynamic cap as well
      vi.stubEnv(ENV_MAX_MCP_DESCRIPTION_LENGTH, '1024');
      const overriddenGet = JSON.parse(
        (
          await new McpGetTool(config)
            .build({ toolName: 'mcp__docs__medium' })
            .execute(new AbortController().signal)
        ).llmContent as string,
      );
      expect(overriddenGet.description.length).toBeLessThanOrEqual(1024);
      expect(
        overriddenGet.description.endsWith(MCP_INSTRUCTIONS_TRUNCATION_SUFFIX),
      ).toBe(true);
    });
  });
});
