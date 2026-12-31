/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscoveredMCPTool } from '../mcp/tools/mcp-tool.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { runLogger } from '../utils/runLogger.js';
import { ToolRegistry } from './tool-registry.js';
import { AskUserTool } from './ask-user.js';
import { AskUserAsyncTool } from './ask-user-async.js';
import { SleepTool } from './sleep.js';
import { CODE_MODE_TOOL_NAME } from './tool-names.js';
import { MODEL_ONLY_HINTS } from '../codemode/types.js';

it('filters model-only request schemas without caching the hidden result', async () => {
  const config = makeFakeConfig();
  vi.spyOn(config, 'getCodeModeExposure').mockReturnValue('only');
  const registry = new ToolRegistry(config, true);
  const modelKey = 'text-model';
  const isHiddenToModel = vi
    .fn(async () => false)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  class MockModelOnlyTool extends MockTool {
    override get exposureHints() {
      return MODEL_ONLY_HINTS;
    }
  }
  registry.registerTool(new MockModelOnlyTool({ name: CODE_MODE_TOOL_NAME }));
  registry.registerTool(
    Object.assign(new MockModelOnlyTool({ name: 'AnalyzeImage' }), {
      isHiddenToModel,
    }),
  );
  registry.registerTool(
    Object.assign(new MockModelOnlyTool({ name: 'AnalyzeFile' }), {
      isHiddenToModel: () => false,
    }),
  );

  const first = await registry.getSchema(modelKey);
  const second = await registry.getSchema(modelKey);
  const view = registry.getToolView(modelKey);
  const third = await registry.getSchema(modelKey);

  expect(first.map(({ name }) => name)).toContain('AnalyzeImage');
  expect(second.map(({ name }) => name)).toEqual([
    CODE_MODE_TOOL_NAME,
    'AnalyzeFile',
  ]);
  expect(view.scriptTools.has('AnalyzeImage')).toBe(false);
  expect(third).toBe(first);
  expect(isHiddenToModel).toHaveBeenCalledTimes(3);
  expect(isHiddenToModel).toHaveBeenCalledWith(modelKey, config);
});

it('hides request tools when CodeMode and MCP exposure are absent', async () => {
  const config = makeFakeConfig();
  const registry = new ToolRegistry(config, true);
  const tool = Object.assign(new MockTool({ name: 'AnalyzeImage' }), {
    isHiddenToModel: () => true,
  });
  registry.registerTool(tool);

  expect(await registry.getSchema('vision-model')).toEqual([]);
});

function mcpTool(server: string, name: string, exposedName?: string) {
  return new DiscoveredMCPTool(
    {} as never,
    server,
    name,
    `${name} description`,
    { type: 'object', properties: {} },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { exposedName, alwaysLoad: exposedName !== undefined },
  );
}

describe('async user interaction tool availability', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps declarations stable across Plan transitions without changing other sessions', async () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new AskUserTool(config));
    registry.registerTool(new AskUserAsyncTool(config));
    registry.registerTool(new SleepTool(config));
    const names = () => registry.getFunctionDeclarations().map((tool) => tool.name);
    expect(names()).toContain('AskUserQuestion');
    expect(registry.getTool('AskUserQuestionAsync')).toBeUndefined();
    expect(registry.getTool('Sleep')).toBeUndefined();
    await config.setAsyncUserInteractionEnabled(true);
    expect(names()).toEqual(expect.arrayContaining(['AskUserQuestionAsync', 'Sleep']));
    expect(names()).toContain('AskUserQuestion');
    expect(registry.getTool('AskUserQuestion')).toBeDefined();
    expect(makeFakeConfig().isAsyncUserInteractionEnabled()).toBe(false);
    const before = registry.getFunctionDeclarations();
    config.planStateManager.enter();
    expect(names()).toEqual(expect.arrayContaining(['AskUserQuestion', 'AskUserQuestionAsync', 'Sleep']));
    expect(registry.getTool('AskUserQuestion')).toBeDefined();
    expect(registry.getFunctionDeclarations()).toBe(before);
    registry.invalidateSchemaCache();
    expect(registry.getFunctionDeclarations()).toEqual(before);
    config.planStateManager.exit();
    registry.invalidateSchemaCache();
    expect(registry.getFunctionDeclarations()).toEqual(before);
    expect(registry.getTool('AskUserQuestion')).toBeDefined();
    await config.setAsyncUserInteractionEnabled(false);
    expect(names()).toContain('AskUserQuestion');
    expect(names()).not.toContain('Sleep');
  });

  it('does not restore a synchronous question excluded by the host', async () => {
    const config = makeFakeConfig();
    await config.setAsyncUserInteractionEnabled(true);
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new AskUserTool(config));
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(['AskUserQuestion']));
    config.planStateManager.enter();
    expect(registry.getTool('AskUserQuestion')).toBeUndefined();
    expect(registry.getFunctionDeclarations()).toEqual([]);
  });

  it('does not expose new tools in a child registry or bypass interactive restrictions', async () => {
    const config = makeFakeConfig();
    await config.setAsyncUserInteractionEnabled(true);
    const child = new ToolRegistry(config, false);
    child.registerTool(new AskUserAsyncTool(config));
    child.registerTool(new SleepTool(config));
    expect(child.getTool('AskUserQuestionAsync')).toBeUndefined();
    expect(child.getTool('Sleep')).toBeUndefined();
    const main = new ToolRegistry(config, true);
    main.registerTool(new AskUserAsyncTool(config));
    main.registerTool(new SleepTool(config));
    vi.spyOn(config, 'shouldHideInteractiveTools').mockReturnValue(true);
    expect(main.getFunctionDeclarations().map((tool) => tool.name)).not.toContain('AskUserQuestionAsync');
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(['Sleep']));
    expect(main.getTool('Sleep')).toBeUndefined();
  });
});

describe('ToolRegistry.getVisibleMcpTools', () => {
  afterEach(() => vi.restoreAllMocks());

  it('includes unregistered tools without changing registrations or cached schemas', () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    const builtin = new MockTool({ name: 'Read' });
    registry.registerTool(builtin);
    const schemas = registry.getFunctionDeclarations();
    const tools = [
      mcpTool('browser', 'snapshot'),
      mcpTool('browser', 'navigate'),
    ];

    expect(registry.getVisibleMcpTools(tools)).toEqual([tools[1], tools[0]]);
    expect(registry.getAllKnownTools()).toEqual([builtin]);
    expect(registry.getFunctionDeclarations()).toBe(schemas);
    expect(registry.getKnownTool(tools[0].name)).toBeUndefined();
  });

  it.each(['mcp__browser__navigate', 'mcp__browser__*', 'mcp__*'])(
    'applies live deny rules to unregistered tools: %s',
    (rule) => {
      const config = makeFakeConfig();
      const registry = new ToolRegistry(config, true);
      const navigate = mcpTool('browser', 'navigate');
      const snapshot = mcpTool('browser', 'snapshot');
      config.permission!.setRules({
        allow: {},
        ask: {},
        deny: { userSettings: [rule] },
      });

      expect(registry.getVisibleMcpTools([navigate, snapshot])).toEqual(
        rule === navigate.name ? [snapshot] : [],
      );
      config.permission!.setRules({ allow: {}, ask: {}, deny: {} });
      expect(registry.getVisibleMcpTools([navigate, snapshot])).toEqual([
        navigate,
        snapshot,
      ]);
    },
  );

  it('filters aliases conflicting with builtins and rechecks live exclusions', () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new MockTool({ name: 'Read' }));
    const tool = mcpTool('browser', 'read', 'Read');
    const warn = vi.spyOn(runLogger, 'warn');

    expect(registry.getVisibleMcpTools([tool])).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    vi.spyOn(config, 'getExcludeTools').mockReturnValue(new Set(['Read']));
    expect(registry.getVisibleMcpTools([tool])).toEqual([tool]);
  });

  it('resolves conflicts across the full catalog without publishing diagnostics', () => {
    const config = makeFakeConfig();
    const emitDiagnostic = vi.fn();
    vi.spyOn(config, 'getSessionMcpManager').mockReturnValue({
      emitDiagnostic,
    } as never);
    const registry = new ToolRegistry(config, true);
    const first = mcpTool('first', 'search', 'SearchDocs');
    const second = mcpTool('second', 'search', 'SearchDocs');
    const visible = mcpTool('first', 'read');
    const warn = vi.spyOn(runLogger, 'warn');

    expect(registry.getVisibleMcpTools([first, second, visible])).toEqual([
      visible,
    ]);
    expect(registry.getVisibleMcpTools([first, visible])).toEqual([
      visible,
      first,
    ]);
    expect(warn).not.toHaveBeenCalled();
    expect(emitDiagnostic).not.toHaveBeenCalled();
  });

  it('uses fresh definitions and deduplicates already registered tools', () => {
    const config = makeFakeConfig();
    const registry = new ToolRegistry(config, true);
    const old = mcpTool('browser', 'navigate');
    const fresh = mcpTool('browser', 'navigate');
    registry.registerTool(old);

    expect(registry.getVisibleMcpTools([fresh, fresh])).toEqual([fresh]);
    expect(registry.getKnownTool(old.name)).toBe(old);
  });
});

describe('ToolRegistry declared MCP latch & CodeMode exposure', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['on', 'only'] as const)(
    'keeps late exposedName alwaysLoad tools callable in CodeMode (%s) scriptTools while omitting them from native declarations',
    (mode) => {
      const config = makeFakeConfig({
        mcpLazyLoad: true,
        getSetting: (section) =>
          section === 'codeMode' ? { mode } : undefined,
      });
      vi.spyOn(config, 'getCodeModeExposure').mockReturnValue(mode);
      class MockCodeModeTool extends MockTool {
        override get exposureHints() {
          return MODEL_ONLY_HINTS;
        }
      }
      const searchWorkspace = mcpTool(
        'qoder-context',
        'search_workspace',
        'SearchWorkspace',
      );
      const discovered: DiscoveredMCPTool[] = [];
      const latch = new Set<string>();
      let latched = false;
      vi.spyOn(config, 'getSessionMcpManager').mockReturnValue({
        peekAppliedRegistration: () => ({ mode: 'full', mcpViaCodeMode: true }),
        getInjectedMcpTools: () => ({
          tools: discovered.map((tool) => ({
            qualifiedName: tool.name,
            serverName: tool.serverName,
            toolName: tool.serverToolName,
            description: tool.description,
            inputSchema: tool.parameterSchema,
            tool,
            alwaysLoad: tool.alwaysLoad,
            source: 'client' as const,
          })),
          includeMetaTools: true,
        }),
        onToolListChange: () => () => {},
        getActiveDeclaredLatch: () => (latched ? latch : undefined),
      } as never);

      const registry = new ToolRegistry(config, true);
      registry.registerTool(new MockCodeModeTool({ name: CODE_MODE_TOOL_NAME }));

      // First request latches empty MCP baseline.
      latched = true;
      expect(
        registry.getModelFunctionDeclarations().map((d) => d.name),
      ).toEqual([CODE_MODE_TOOL_NAME]);

      // Late arrival of alwaysLoad + exposedName tool.
      discovered.push(searchWorkspace);
      registry.registerTool(searchWorkspace);
      registry.refreshMcpDeclaredState();

      expect(
        registry.getModelFunctionDeclarations().map((d) => d.name),
      ).toEqual([CODE_MODE_TOOL_NAME]);
      expect(registry.getToolView().scriptTools.get('SearchWorkspace')).toBe(
        searchWorkspace,
      );
      expect(
        registry.getProgrammaticToolCatalog().map((item) => item.name),
      ).toContain('SearchWorkspace');
      expect(registry.getTool('SearchWorkspace')).toBe(searchWorkspace);
      expect(registry.getTool(searchWorkspace.name)).toBe(searchWorkspace);
    },
  );

  it('maintains independent per-subagent baselines across multi-turn execution and agentId resume', async () => {
    const config = makeFakeConfig({
      mcpLazyLoad: true,
      getSetting: (section) =>
        section === 'codeMode' ? { mode: 'on' } : undefined,
    });
    vi.spyOn(config, 'getCodeModeExposure').mockReturnValue('on');
    class MockCodeModeTool extends MockTool {
      override get exposureHints() {
        return MODEL_ONLY_HINTS;
      }
    }
    const lateSearch = new DiscoveredMCPTool(
      {} as never,
      'late',
      'Search',
      'late search',
      { type: 'object', properties: {} },
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { alwaysLoad: true },
    );
    const discovered: DiscoveredMCPTool[] = [];
    const scopeLatches = new Map<string, ReadonlySet<string>>();
    let notifyChange: (() => void) | undefined;
    vi.spyOn(config, 'getSessionMcpManager').mockReturnValue({
      peekAppliedRegistration: () => ({ mode: 'full', mcpViaCodeMode: true }),
      getInjectedMcpTools: () => ({
        tools: discovered.map((tool) => ({
          qualifiedName: tool.name,
          serverName: tool.serverName,
          toolName: tool.serverToolName,
          description: tool.description,
          inputSchema: tool.parameterSchema,
          tool,
          alwaysLoad: tool.alwaysLoad,
          source: 'client' as const,
        })),
        includeMetaTools: true,
      }),
      onToolListChange: (cb: () => void) => {
        notifyChange = cb;
        return () => {};
      },
      getActiveDeclaredLatch: (scopeId = 'main') => scopeLatches.get(scopeId),
    } as never);

    // Subagent 1 starts before lateSearch connects and latches empty baseline.
    const sub1 = new ToolRegistry(config, false, {
      latchScopeId: 'agent:sub-1',
    });
    sub1.registerTool(new MockCodeModeTool({ name: CODE_MODE_TOOL_NAME }));
    scopeLatches.set('agent:sub-1', new Set());
    expect((await sub1.getSchema('test-model')).map((t) => t.name)).toEqual([
      CODE_MODE_TOOL_NAME,
    ]);

    // Late alwaysLoad MCP tool connects mid-conversation of subagent 1.
    discovered.push(lateSearch);
    notifyChange?.();

    expect((await sub1.getSchema('test-model')).map((t) => t.name)).toEqual([
      CODE_MODE_TOOL_NAME,
    ]);
    expect(sub1.getToolView().scriptTools.get(lateSearch.name)).toBe(lateSearch);

    // Resuming sub-1 with a newly built ToolRegistry reuses 'agent:sub-1' baseline.
    const sub1Resumed = new ToolRegistry(config, false, {
      latchScopeId: 'agent:sub-1',
    });
    sub1Resumed.registerTool(
      new MockCodeModeTool({ name: CODE_MODE_TOOL_NAME }),
    );
    expect(
      (await sub1Resumed.getSchema('test-model')).map((t) => t.name),
    ).toEqual([CODE_MODE_TOOL_NAME]);
    expect(sub1Resumed.getToolView().scriptTools.get(lateSearch.name)).toBe(
      lateSearch,
    );

    // A fresh subagent sub-2 spawned after lateSearch connected gets lateSearch natively.
    const sub2 = new ToolRegistry(config, false, {
      latchScopeId: 'agent:sub-2',
    });
    sub2.registerTool(new MockCodeModeTool({ name: CODE_MODE_TOOL_NAME }));
    scopeLatches.set('agent:sub-2', new Set([lateSearch.name]));
    expect((await sub2.getSchema('test-model')).map((t) => t.name)).toEqual([
      CODE_MODE_TOOL_NAME,
      lateSearch.name,
    ]);

    // Clearing sub-1's latch without changing the registered tool list automatically invalidates sub-1's cached ToolView.
    scopeLatches.delete('agent:sub-1');
    expect((await sub1.getSchema('test-model')).map((t) => t.name)).toEqual([
      CODE_MODE_TOOL_NAME,
      lateSearch.name,
    ]);
  });
});
