/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import { normalizeMcpSegment } from '../mcp/tools/mcp-names.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import {
  getMcpInstructionsDeltaAttachments,
  resetMcpInstructionsDeltaState,
} from '../attachments/generators/mcp-generators.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import type { Message } from '../protocol/transcript/message.js';
import type { ModelStreamTool } from '../provider/modelStreamRequest.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { testListedModel } from '../test-utils/listed-model.js';
import { resolveExposure } from '../tools/tool-exposure.js';
import type { ToolExposureHints } from '../codemode/types.js';
import { ContextUsageService } from './service.js';
import type { TokenCounter } from './counter.js';
import type { ContextMemoryEntry } from './types.js';

vi.mock('../services/session-state-usage.js', async (original) => ({
  ...await original<typeof import('../services/session-state-usage.js')>(),
  loadLatestSessionUsage: vi.fn(async () => null),
}));
afterEach(() => vi.restoreAllMocks());

function fixture() {
  let messages: readonly Message[] = [];
  let revision = 0;
  const schemas: ModelStreamTool[] = [{ name: 'Read', description: 'read', parameters: {} }];
  const toolView: ReturnType<ReturnType<Config['getToolRegistry']>['getToolView']> = {
    declared: [], scriptTools: new Map(), exposure: new Map(),
  };
  const memoryEntries: ContextMemoryEntry[] = [{
    label: 'Rules', path: '/project/AGENTS.md', fileType: 'instruction',
    scope: 'project', renderedText: 'native rules',
  }];
  const model = testListedModel('fixture-model', {
    max_input_tokens: 100_000, max_output_tokens: 16_000,
    default_context_window: 100_000,
  });
  const mcp = {
    getMcpServers: vi.fn(() => ({})),
    getLazyDiscoveredMcpTools: vi.fn(() => []),
    getConnectedServerInstructions: vi.fn(() => []),
  };
  const config = Object.assign(makeFakeConfig(), {
    getModel: () => model.key,
    getModelProviderManager: () => ({
      getMainModel: async () => model,
      getModel: async () => model,
      getContextUsageSelectionRevision: () => revision,
    }),
    getSessionArtifactProjectRoot: () => '/project',
    getSessionId: () => 'context-v2-test',
    getEffectiveContextWindow: () => 100_000,
    getSystemPrompt: () => [{ type: 'text', text: 'system prompt' }],
    getToolRegistry: () => ({
      getSchema: async () => schemas,
      getToolView: () => toolView,
      hasToolEnabled: () => false,
    }),
    getSkillManager: () => ({
      getUsageScore: () => 0,
      getSkillVisibilityOverride: () => undefined,
    }),
    getSkillListingMaxDescChars: () => 300,
    getSkillListingBudgetFraction: () => 0.02,
    getSkillVisibilityOverrides: () => ({}),
    getAgentRegistry: () => ({ getDefinition: () => undefined }),
    getMemoryContextManager: () => ({
      getUserContext: () => ({ agentsMd: 'native rules', currentDate: 'today' }),
      getContextUsageMemoryEntries: () => memoryEntries,
    }),
    getSessionMcpManager: () => mcp,
    isContextManagementEnabled: () => true,
  });
  const params = { config, getMessages: () => messages };
  return {
    config, params, schemas, mcp, memoryEntries, toolView,
    setMessages: (value: readonly Message[]) => { messages = value; },
    changeRevision: () => { revision++; },
  };
}

function exposeTools(
  f: ReturnType<typeof fixture>,
  mode: 'on' | 'only' | undefined,
  tools: Array<{ name: string; hints?: ToolExposureHints }>,
  patterns: string[] = [],
) {
  const entries = tools.map(({ name, hints = {} }) => ({
    name,
    exposureHints: hints,
    getSchema: vi.fn((model: string) => ({
      name,
      description: `${model}: ${name} full definition`,
      parametersJsonSchema: { type: 'object', properties: { input: { type: 'string' } } },
    })),
    exposure: resolveExposure({ name, exposureHints: hints }, {
      codeMode: mode, mcpViaCodeMode: mode !== undefined, metaCall: true, patterns,
    }),
  }));
  f.toolView.codeMode = mode;
  f.toolView.exposure = new Map(entries.map((tool) => [tool.name, tool.exposure]));
  f.toolView.scriptTools = new Map(entries
    .filter((tool) => !tool.exposureHints.modelOnly && !tool.exposureHints.metaTool)
    .map((tool) => [tool.name, tool])) as unknown as typeof f.toolView.scriptTools;
  f.schemas.splice(0, f.schemas.length, ...entries
    .filter((tool) => tool.exposure === 'declared')
    .map((tool) => ({ name: tool.name, description: `Declared ${tool.name}`, parameters: {} })));
  if (mode) f.schemas.push({ name: 'CodeMode', description: 'Inline signatures and deferred names', parameters: {} });
  return entries;
}

describe('ContextUsageService', () => {
  it.each(['on', 'only', undefined] as const)(
    'separates declared, inline, hidden and deferred built-ins in CodeMode %s',
    async (mode) => {
      const f = fixture();
      const tools = exposeTools(f, mode, [
        { name: 'Read' },
        { name: 'NotebookEdit', hints: { defaultDeferred: true } },
        { name: 'Agent', hints: { modelOnly: true } },
        { name: 'mcp_call', hints: { metaTool: 'mcp' } },
      ]);
      const service = new ContextUsageService();
      const result = await service.collect(f.params);
      const used = result.categories.find((c) => c.id === 'system_tools');
      expect(used?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'Agent' }),
      ]));
      if (mode === 'only') {
        expect(used?.items).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Read' })]));
      } else {
        expect(used?.items).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Read' })]));
      }
      const deferred = result.categories.find((c) => c.id === 'system_tools_deferred');
      if (mode) {
        expect(deferred).toMatchObject({ tokens: 0, percentage: 0, items: [
          { label: 'NotebookEdit', name: 'NotebookEdit', tokens: 0, percentage: 0, referenceTokens: expect.any(Number) },
        ] });
        expect(deferred?.referenceTokens).toBeGreaterThan(0);
        expect(tools.find((tool) => tool.name === 'NotebookEdit')?.getSchema).toHaveBeenCalledWith('fixture-model');
      } else {
        expect(deferred).toBeUndefined();
      }
      expect(tools.find((tool) => tool.name === 'Read')?.getSchema).not.toHaveBeenCalled();
      expect(tools.find((tool) => tool.name === 'Agent')?.getSchema).not.toHaveBeenCalled();
      expect(tools.find((tool) => tool.name === 'mcp_call')?.getSchema).not.toHaveBeenCalled();
      const { categories: _categories, ...summary } = result;
      expect(await service.collectSummary(f.params)).toEqual(summary);
    },
  );

  it('keeps final schema overrides authoritative even when exposure says deferred', async () => {
    const f = fixture();
    const tools = exposeTools(f, 'only', [
      { name: 'NotebookEdit', hints: { defaultDeferred: true } },
    ]);
    f.schemas.push({ name: 'NotebookEdit', description: 'Host schema override', parameters: {} });
    const result = await new ContextUsageService().collect(f.params);
    expect(result.categories.find((c) => c.id === 'system_tools_deferred')).toBeUndefined();
    expect(result.categories.find((c) => c.id === 'system_tools')?.items)
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'NotebookEdit' })]));
    expect(tools[0].getSchema).not.toHaveBeenCalled();
  });

  it('uses configured deferral rather than treating every script-callable tool as deferred', async () => {
    const f = fixture();
    exposeTools(f, 'on', [
      { name: 'Read' },
      { name: 'NotebookEdit', hints: { defaultDeferred: true } },
      { name: 'Bash' },
    ], ['Read', '!NotebookEdit']);
    const result = await new ContextUsageService().collect(f.params);
    expect(result.categories.find((c) => c.id === 'system_tools_deferred')?.items)
      .toEqual([expect.objectContaining({ name: 'Read' })]);
    expect(result.categories.find((c) => c.id === 'system_tools')?.items)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'Bash' }),
        expect.objectContaining({ name: 'NotebookEdit' }),
      ]));
  });

  it.each(['on', 'only'] as const)('uses the host view for pinned MCP tools in CodeMode %s', async (mode) => {
    const f = fixture();
    const serverName = '中文连接器';
    const serverKey = normalizeMcpSegment(serverName);
    const name = `mcp__${serverKey}__pinned`;
    f.mcp.getMcpServers.mockReturnValue({ [serverName]: {} });
    exposeTools(f, mode, [{ name, hints: { namespace: { kind: 'mcp', server: serverName }, pinned: true } }]);
    const result = await new ContextUsageService().collect(f.params);
    const deferred = result.categories.find((c) => c.id === 'mcp_tools_deferred');
    if (mode === 'only') {
      expect(deferred?.items).toEqual([
        expect.objectContaining({ name, serverKey, serverName, tokens: 0, percentage: 0, isMcpGetCalled: false }),
      ]);
      expect(result.categories.find((c) => c.id === 'mcp_tools')?.tokens).toBe(0);
    } else {
      expect(deferred).toBeUndefined();
      expect(result.categories.find((c) => c.id === 'mcp_tools')?.items)
        .toEqual([expect.objectContaining({ name, serverKey, serverName })]);
    }
  });

  it('deduplicates full-mode MCP references and does not restore host-hidden tools from discovery', async () => {
    const f = fixture();
    const name = 'mcp__server__read';
    const hidden = 'mcp__server__hidden';
    const filtered = 'mcp__server__filtered';
    const inline = 'mcp__server__inline';
    f.mcp.getMcpServers.mockReturnValue({ server: {} });
    const tools = exposeTools(f, undefined, [
      { name: 'mcp_call', hints: { metaTool: 'mcp' } },
      { name, hints: { namespace: { kind: 'mcp', server: 'server' }, defaultDeferred: true } },
      { name: filtered, hints: { namespace: { kind: 'mcp', server: 'server' }, pinned: true } },
    ]);
    f.schemas.splice(f.schemas.findIndex((schema) => schema.name === filtered), 1);
    f.toolView.exposure = new Map([...f.toolView.exposure, [hidden, 'hidden'], [inline, 'inline']]);
    f.mcp.getLazyDiscoveredMcpTools.mockReturnValue([name, hidden, filtered, inline].map((qualifiedName) => ({
      qualifiedName, serverName: 'server', description: 'discovery version', inputSchema: { type: 'object' },
    })) as never[]);
    const result = await new ContextUsageService().collect(f.params);
    const items = result.categories.find((c) => c.id === 'mcp_tools_deferred')?.items;
    expect(items).toEqual([expect.objectContaining({ name })]);
    expect(tools.find((tool) => tool.name === name)?.getSchema).toHaveBeenCalledOnce();
    expect(result.categories.find((c) => c.id === 'system_tools_deferred')).toBeUndefined();
  });

  it.each([false, true])('does not surface discovery-only MCP tools without a usable route (CodeMode=%s)', async (codeMode) => {
    const f = fixture();
    if (codeMode) exposeTools(f, 'on', [{ name: 'Read' }]);
    f.mcp.getLazyDiscoveredMcpTools.mockReturnValue([{
      qualifiedName: 'mcp__server__excluded', serverName: 'server', description: 'unreachable', inputSchema: {},
    }] as never[]);
    const result = await new ContextUsageService().collect(f.params);
    expect(result.categories.find((c) => c.id === 'mcp_tools_deferred')).toBeUndefined();
  });

  it('uses the host registry rather than the underlying Config registry', async () => {
    const f = fixture();
    const getSchema = vi.fn(() => [{ name: 'PresentFiles', description: 'Host tool', parameters: {} }]);
    const hostRegistry = {
      getSchema,
      getToolView: () => f.toolView,
      hasToolEnabled: () => false,
    } as unknown as ReturnType<Config['getToolRegistry']>;
    const result = await new ContextUsageService().collect({
      ...f.params,
      getToolRegistry: () => hostRegistry,
    });
    expect(getSchema).toHaveBeenCalledWith('fixture-model');
    expect(result.categories.find((category) => category.id === 'system_tools')?.items)
      .toEqual([expect.objectContaining({ name: 'PresentFiles' })]);
  });

  it('shares summary/full budgets and keeps memory outside message scanning', async () => {
    const { params } = fixture();
    const service = new ContextUsageService();
    const full = await service.collect(params);
    const summary = await service.collectSummary(params);
    expect(summary).toEqual({ model: full.model, window: full.window, autoCompact: full.autoCompact });
    expect(full.categories.find((c) => c.id === 'messages')?.tokens ?? 0).toBe(0);
    expect(full.categories.find((c) => c.id === 'memory_files')?.items).toEqual([
      expect.objectContaining({ path: '/project/AGENTS.md', label: 'Rules' }),
    ]);
    expect(full.categories.filter((c) => c.kind === 'used').reduce((sum, c) => sum + c.tokens, 0))
      .toBe(full.window.usedTokens);
  });

  it('captures history after asynchronous prompt preparation', async () => {
    const f = fixture();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const service = new ContextUsageService();
    const pending = service.collect({
      ...f.params,
      ensureSystemPrompt: async () => { await ready; return [{ type: 'text', text: 'prepared' }]; },
    });
    f.setMessages([createUserMessage('a new message that arrived while waiting')]);
    release();
    const result = await pending;
    expect(result.categories.find((c) => c.id === 'messages')?.tokens).toBeGreaterThan(0);
  });

  it('uses current frozen memory after refresh without mutating an old fork snapshot', async () => {
    const f = fixture();
    const oldPrefix = [createUserMessage('old memory prefix')];
    const snapshot = { model: 'fixture-model', requestPrefixMessages: oldPrefix } as unknown as CacheSafeQuerySnapshot;
    const before = JSON.stringify(snapshot);
    (f.config as unknown as { getCacheSafeQuerySnapshot?: () => CacheSafeQuerySnapshot | null }).getCacheSafeQuerySnapshot =
      () => snapshot;
    const result = await new ContextUsageService().collect(f.params);
    expect(result.categories.find((c) => c.id === 'memory_files')?.items?.[0].label).toBe('Rules');
    expect(JSON.stringify(snapshot)).toBe(before);
  });

  it('counts only declared schemas and keeps deferred references separate', async () => {
    const f = fixture();
    const name = '钉钉';
    const serverKey = normalizeMcpSegment(name);
    f.schemas.push({ name: `mcp__${serverKey}__read`, parameters: {} }, { name: 'mcp_call', parameters: {} });
    f.mcp.getMcpServers.mockReturnValue({ [name]: {} });
    f.mcp.getConnectedServerInstructions.mockReturnValue([
      { serverName: name, instructions: 'Instructions' },
    ] as never[]);
    f.mcp.getLazyDiscoveredMcpTools.mockReturnValue([
      { qualifiedName: `mcp__${serverKey}__search`, serverName: name, description: 'Search', inputSchema: { type: 'object' } },
    ] as never[]);
    const result = await new ContextUsageService().collect(f.params);
    expect(result.categories.find((c) => c.id === 'mcp_tools')?.items).toEqual([
      expect.objectContaining({ serverName: name, name: `mcp__${serverKey}__read` }),
    ]);
    expect(result.categories.find((c) => c.id === 'mcp_instructions')?.items?.[0])
      .toMatchObject({ serverKey, serverName: name });
    expect(result.categories.find((c) => c.id === 'mcp_tools_deferred'))
      .toMatchObject({ tokens: 0, percentage: 0, referenceTokens: expect.any(Number) });
  });

  it('counts actual delivered mcp_instructions_delta blocks across multi-batch connections and excludes pre-compaction deltas after compact re-injection', async () => {
    const f = fixture();
    // 1 char = 1 token counter so category weights directly verify delivered character lengths
    const charCounter: TokenCounter = {
      countText: (text) => text.length,
      countSystemPrompt: () => 10,
      countToolSchema: () => 10,
      countProjectedMessages: (msgs) => JSON.stringify(msgs).length,
    };
    const service = new ContextUsageService({
      counter: charCounter,
      countRequestTotal: ({ messages }) => ({
        tokens: 50_000 + messages.length * 100,
        source: 'estimate',
      }),
    });

    const attCtx = createAttachmentContext('/project', 'context-v2-test');
    const batch1Servers = [
      { serverName: 'srv-a', instructions: 'A'.repeat(6_000) },
      { serverName: 'srv-b', instructions: 'B'.repeat(6_000) },
    ];
    const batch2Servers = [
      ...batch1Servers,
      { serverName: 'srv-c', instructions: 'C'.repeat(6_000) },
      { serverName: 'srv-d', instructions: 'D'.repeat(6_000) },
    ];

    // Turn 1: Batch 1 connects (2 servers -> each gets full 4,096 body, ~8,212 chars)
    f.mcp.getConnectedServerInstructions.mockReturnValue(batch1Servers as never[]);
    const [delta1] = getMcpInstructionsDeltaAttachments(attCtx, {
      mcpClientManager: f.mcp,
    });
    const deltaMsg1 = createAttachmentMessage(delta1);

    // Turn 2: Batch 2 connects (2 more servers -> each also gets full 4,096 body, ~8,212 chars)
    f.mcp.getConnectedServerInstructions.mockReturnValue(batch2Servers as never[]);
    const [delta2] = getMcpInstructionsDeltaAttachments(attCtx, {
      mcpClientManager: f.mcp,
    });
    const deltaMsg2 = createAttachmentMessage(delta2);

    const expectedTwoBatchChars =
      delta1.addedBlocks.reduce((sum, b) => sum + b.length, 0) +
      delta2.addedBlocks.reduce((sum, b) => sum + b.length, 0);
    expect(expectedTwoBatchChars).toBeGreaterThan(16_000);

    f.setMessages([
      deltaMsg1,
      createUserMessage('turn 1'),
      deltaMsg2,
      createUserMessage('turn 2'),
    ]);
    const multiBatchReport = await service.collect(f.params);
    const multiBatchCat = multiBatchReport.categories.find(
      (c) => c.id === 'mcp_instructions',
    )!;
    expect(multiBatchCat.items?.map((i) => i.label)).toEqual([
      'srv-a',
      'srv-b',
      'srv-c',
      'srv-d',
    ]);
    expect(multiBatchCat.tokens).toBe(expectedTwoBatchChars);

    // Compaction: reset delta state and re-inject all 4 servers in a single <=10,000-char delta
    resetMcpInstructionsDeltaState(attCtx);
    const [postCompactDelta] = getMcpInstructionsDeltaAttachments(attCtx, {
      mcpClientManager: f.mcp,
    });
    const postCompactDeltaMsg = createAttachmentMessage(postCompactDelta);
    const expectedPostCompactChars = postCompactDelta.addedBlocks.reduce(
      (sum, b) => sum + b.length,
      0,
    );
    expect(expectedPostCompactChars).toBeLessThanOrEqual(10_000);

    const compactBoundary: Message = {
      type: 'system',
      subtype: 'compact_boundary',
      content: '',
      level: 'info',
      uuid: 'compact-boundary-1',
      timestamp: '2026-12-15T00:00:00.000Z',
    };
    const compactSummary = createUserMessage('compacted summary', {
      isCompactSummary: true,
    });

    // Even when pre-compact deltas remain earlier in the array before compact_boundary,
    // only the post-compact re-injected blocks are counted (no double counting).
    f.setMessages([
      deltaMsg1,
      deltaMsg2,
      compactBoundary,
      compactSummary,
      postCompactDeltaMsg,
      createUserMessage('turn 3'),
    ]);
    const postCompactReport = await service.collect(f.params);
    const postCompactCat = postCompactReport.categories.find(
      (c) => c.id === 'mcp_instructions',
    )!;
    expect(postCompactCat.tokens).toBe(expectedPostCompactChars);
  });

  it('tolerates a model-selection change during preparation instead of throwing', async () => {
    const f = fixture();
    const report = await new ContextUsageService().collect({
      ...f.params,
      ensureSystemPrompt: async () => { f.changeRevision(); return []; },
    });
    expect(report.model).toBe('fixture-model');
  });

  it('shares an injected TokenCounter between request total and per-category breakdown', async () => {
    const f = fixture();
    const counter: TokenCounter = {
      countText: vi.fn(() => 20),
      countSystemPrompt: vi.fn(() => 100),
      countToolSchema: vi.fn(() => 50),
      countProjectedMessages: vi.fn(() => 30),
    };
    const service = new ContextUsageService({ counter });
    const report = await service.collect(f.params);
    expect(report.window.usedTokens).toBe(150);
    expect(counter.countSystemPrompt).toHaveBeenCalledTimes(2);
    expect(counter.countProjectedMessages).toHaveBeenCalledTimes(2);
  });

  it('supports an async remote countRequestTotal over an atomic pre-captured snapshot', async () => {
    const f = fixture();
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const countRequestTotal = vi.fn(async (input, signal?: AbortSignal) => {
      expect(input.counter).toBeDefined();
      expect(signal).toBe(controller.signal);
      entered();
      await ready;
      return { tokens: 500, source: 'estimate' as const };
    });
    const service = new ContextUsageService({ countRequestTotal });
    const pending = service.collect({ ...f.params, signal: controller.signal });
    await started;
    // Mutations arriving while waiting for the async tokenizer must not leak into this snapshot.
    f.setMessages([createUserMessage('late message while tokenizer is in flight')]);
    f.mcp.getConnectedServerInstructions.mockReturnValue([
      { serverName: 'late-server', instructions: 'late' },
    ] as never[]);
    release();
    const report = await pending;
    expect(report.window.usedTokens).toBe(500);
    expect(report.categories.find((c) => c.id === 'messages')?.tokens).toBe(0);
    expect(report.categories.find((c) => c.id === 'mcp_instructions')?.items).toEqual([]);
  });

  it('omits raw server lastRequestInputTokens and forwards workingDirectory to countRequestTotal', async () => {
    const f = fixture();
    (f.config as unknown as { getWorkingDir: () => string }).getWorkingDir = () => '/repo/packages/app';
    f.setMessages([
      createAssistantMessage(
        { messageId: 'm1', model: 'fixture-model', blocks: [{ type: 'text', text: 'hi' }] },
        'req-1',
        undefined,
        { ...cloneUsage(), input_tokens: 12_345, output_tokens: 100 },
      ),
    ]);
    const countRequestTotal = vi.fn(async (input) => {
      expect(input.workingDirectory).toBe('/repo/packages/app');
      return { tokens: 12_445, source: 'usage' as const };
    });
    const report = await new ContextUsageService({ countRequestTotal }).collect(f.params);
    expect(report.window).not.toHaveProperty('lastRequestInputTokens');
    expect(report.window).not.toHaveProperty('totalSource');
    expect(report.window.usedTokens).toBe(12_445);
  });

  it('resolves loaded skill sources from SkillManager even when the skill is not in the catalog', async () => {
    const f = fixture();
    (f.config as unknown as { getSkillManager: () => unknown }).getSkillManager = () => ({
      getUsageScore: () => 0,
      getSkillVisibilityOverride: () => undefined,
      getModelVisibleSkills: () => [],
      getAllSkills: () => [
        {
          name: 'manual-only',
          source: 'user',
          location: '/user/.qoder/skills/manual-only/SKILL.md',
        },
      ],
    });
    f.setMessages([
      createUserMessage('loaded manual skill body instructions', {
        isMeta: true,
        invokedSkill: {
          name: 'manual-only',
          path: '/user/.qoder/skills/manual-only/SKILL.md',
        },
      }),
    ]);
    const report = await new ContextUsageService().collect(f.params);
    expect(report.categories.find((c) => c.id === 'skills')?.items).toEqual([
      expect.objectContaining({
        name: 'manual-only',
        label: 'manual-only',
        role: 'loaded',
        source: 'user',
      }),
    ]);
    expect(report.categories.find((c) => c.id === 'messages')?.tokens ?? 0).toBe(0);
  });

  it('lazily caches one ContextUsageService per Config via getContextUsageService()', async () => {
    const { Config } = await import('../config/config.js');
    const holder = {} as InstanceType<typeof Config>;
    const first = Config.prototype.getContextUsageService.call(holder);
    const second = Config.prototype.getContextUsageService.call(holder);
    expect(first).toBeInstanceOf(ContextUsageService);
    expect(second).toBe(first);
  });
});
