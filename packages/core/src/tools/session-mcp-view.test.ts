/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import type {
  DiscoveredMCPPrompt,
  DiscoveredMCPResource,
} from './mcp-client.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { mcpSessionMetadataKey } from './mcp-session-config.js';
import { passesSessionFilter, SessionMcpView } from './session-mcp-view.js';
import type { ToolRegistry } from './tool-registry.js';

/**
 * Construct a minimal `DiscoveredMCPTool` stub. We only need the
 * `serverName`, `serverToolName`, and `trust` accessors for these
 * tests + the `withTrust` clone semantic.
 */
function mkTool(
  serverName: string,
  serverToolName: string,
  trust?: boolean,
  alwaysLoad = false,
  visibility?: readonly string[],
): DiscoveredMCPTool {
  return new DiscoveredMCPTool(
    // mcpTool stub: tests only inspect `trust` / `name` / `serverName`,
    // never invoke the underlying CallableTool.
    undefined as unknown as ConstructorParameters<typeof DiscoveredMCPTool>[0],
    serverName,
    serverToolName,
    /* description */ 'd',
    /* parameterSchema */ { type: 'object', properties: {} },
    trust,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    alwaysLoad,
    false,
    undefined,
    undefined,
    undefined,
    visibility,
  );
}

function mkPrompt(name: string): DiscoveredMCPPrompt {
  return {
    name,
    serverName: 'srv',
    invoke: vi.fn(),
  };
}

function mkResource(uri: string): DiscoveredMCPResource {
  return { uri, name: uri, serverName: 'srv' };
}

function mkRegistries() {
  const toolMap = new Map<string, DiscoveredMCPTool>();
  const tools = {
    getSessionConfig: () => undefined,
    registerTool: vi.fn((t: DiscoveredMCPTool) => {
      toolMap.set(t.name, t);
    }),
    removeMcpToolsByServer: vi.fn((name: string) => {
      for (const [k, t] of toolMap) {
        if (t.serverName === name) toolMap.delete(k);
      }
    }),
    _toolMap: toolMap,
  } as unknown as ToolRegistry & {
    registerTool: ReturnType<typeof vi.fn>;
    removeMcpToolsByServer: ReturnType<typeof vi.fn>;
    _toolMap: Map<string, DiscoveredMCPTool>;
  };

  const promptList: DiscoveredMCPPrompt[] = [];
  const prompts = {
    registerPrompt: vi.fn((p: DiscoveredMCPPrompt) => {
      promptList.push(p);
    }),
    removePromptsByServer: vi.fn(() => {
      promptList.length = 0;
    }),
    _list: promptList,
  } as unknown as PromptRegistry & {
    registerPrompt: ReturnType<typeof vi.fn>;
    removePromptsByServer: ReturnType<typeof vi.fn>;
    _list: DiscoveredMCPPrompt[];
  };

  const resourceList: DiscoveredMCPResource[] = [];
  const resources = {
    registerResource: vi.fn((r: DiscoveredMCPResource) => {
      resourceList.push(r);
    }),
    removeResourcesByServer: vi.fn(() => {
      resourceList.length = 0;
    }),
    _list: resourceList,
  } as unknown as ResourceRegistry & {
    registerResource: ReturnType<typeof vi.fn>;
    removeResourcesByServer: ReturnType<typeof vi.fn>;
    _list: DiscoveredMCPResource[];
  };

  return { tools, prompts, resources };
}

/** `new MCPServerConfig('node', …)` with only the named metadata set. */
function nodeCfg({
  trust,
  includeTools,
  excludeTools,
}: Pick<MCPServerConfig, 'trust' | 'includeTools' | 'excludeTools'>) {
  return new MCPServerConfig(
    'node',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    trust,
    undefined,
    includeTools,
    excludeTools,
  );
}

/** The metadata key of `{ command: 'node', ...fields }`. */
const keyOf = (fields: object = {}) =>
  mcpSessionMetadataKey({ command: 'node', ...fields } as MCPServerConfig);

describe('passesSessionFilter', () => {
  it('returns true with no filters', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'))).toBe(true);
  });
  it('returns false when excluded (exclude wins over include)', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'), ['foo'], ['foo'])).toBe(
      false,
    );
  });
  it('returns true when included only', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'), ['foo'])).toBe(true);
    expect(passesSessionFilter(mkTool('s', 'bar'), ['foo'])).toBe(false);
  });
  it('strips parens form from include entries', () => {
    expect(passesSessionFilter(mkTool('s', 'foo'), ['foo(arg1,arg2)'])).toBe(
      true,
    );
  });
});

describe('mcpSessionMetadataKey', () => {
  it('normalizes equivalent filters without erasing include-list presence', () => {
    const first = keyOf({
      includeTools: ['beta', 'alpha(args)', 'alpha(args)'],
      excludeTools: ['zeta', 'zeta'],
    });
    const equivalent = keyOf({
      includeTools: ['alpha', 'beta'],
      excludeTools: ['zeta'],
    });

    expect(first).toBe(equivalent);
    expect(keyOf()).not.toBe(keyOf({ includeTools: [] }));
  });

  it('participates trust and excludeTools in the key', () => {
    // Three-state trust: true, false, and absent must all key distinctly,
    // or a trust-only settings edit would never re-apply.
    expect(keyOf({ trust: true })).not.toBe(keyOf());
    expect(keyOf({ trust: false })).not.toBe(keyOf());
    expect(keyOf({ trust: true })).not.toBe(keyOf({ trust: false }));
    expect(keyOf({ excludeTools: ['foo'] })).not.toBe(keyOf());
  });

  it('keys a JSON null include list as absent, distinct from an explicit empty list', () => {
    const withNull = keyOf({ includeTools: null });
    expect(withNull).toBe(keyOf());
    expect(withNull).not.toBe(keyOf({ includeTools: [] }));
  });

  it('coerces malformed filter shapes instead of throwing', () => {
    const malformed = [
      { excludeTools: 'x' },
      { includeTools: 'foo' },
      { includeTools: [123] },
      { excludeTools: 42 },
    ];
    for (const fields of malformed) {
      expect(() => keyOf(fields)).not.toThrow();
    }
    // Non-array / non-string entries coerce to the nearest valid form, so
    // the key stays responsive instead of aborting the reconciliation pass.
    expect(keyOf({ includeTools: [123] })).toBe(keyOf({ includeTools: [] }));
    expect(keyOf({ excludeTools: 'x' })).toBe(keyOf());
  });
});

describe('SessionMcpView', () => {
  const cfg = new MCPServerConfig('node');

  /** A view on 'srv' over fresh mock registries, or the given `custom` ones. */
  function mkView(
    config: MCPServerConfig = cfg,
    custom: {
      tools?: ToolRegistry;
      prompts?: PromptRegistry;
      resources?: ResourceRegistry;
    } = {},
    sessionId = 'sid',
  ) {
    const regs = mkRegistries();
    const view = new SessionMcpView(
      custom.tools ?? regs.tools,
      custom.prompts ?? regs.prompts,
      custom.resources ?? regs.resources,
      sessionId,
      'srv',
      config,
    );
    return { view, ...regs };
  }

  it('applyTools registers filtered tools, calls remove first', () => {
    const { view, tools } = mkView();
    view.applyTools([mkTool('srv', 'foo'), mkTool('srv', 'bar')]);
    expect(tools.removeMcpToolsByServer).toHaveBeenCalledWith('srv');
    expect(tools.registerTool).toHaveBeenCalledTimes(2);
  });

  it('applyTools per-session trust copy: snapshot tool NOT mutated (V21 C7)', () => {
    const snapshotTool = mkTool('srv', 'foo', /*trust*/ false);
    const { view: viewA, tools } = mkView(nodeCfg({ trust: true }), {}, 'A');
    viewA.applyTools([snapshotTool]);
    expect(snapshotTool.trust).toBe(false);
    // The registered tool is a clone with session A's trust.
    const registered = tools._toolMap.get(snapshotTool.name);
    expect(registered).toBeDefined();
    expect(registered!.trust).toBe(true);
    expect(registered).not.toBe(snapshotTool);
  });

  it('preserves App-only visibility through filtered pooled views and clears stale snapshots', () => {
    const { tools, prompts, resources } = mkRegistries();
    const snapshot = [
      mkTool('srv', 'token', false, false, ['app']),
      mkTool('srv', 'excluded', false, false, ['app']),
    ];
    const cfg = Object.assign(new MCPServerConfig('node'), {
      trust: true,
      excludeTools: ['excluded'],
    });
    const view = new SessionMcpView(tools, prompts, resources, 'A', 'srv', cfg);
    view.applyTools(snapshot);
    const registered = [...tools._toolMap.values()];
    expect(registered).toHaveLength(1);
    expect(registered[0].isModelVisible).toBe(false);
    expect(registered[0].isAppVisible).toBe(true);
    expect(registered[0].trust).toBe(true);
    expect(snapshot[0].trust).toBe(false);
    view.applyTools([]);
    expect(tools._toolMap.size).toBe(0);
  });

  it('applyTools skips clone when trust matches (allocation pin)', () => {
    const snapshotTool = mkTool('srv', 'foo', /*trust*/ true);
    const { view: viewA, tools } = mkView(nodeCfg({ trust: true }), {}, 'A');
    viewA.applyTools([snapshotTool]);
    expect(tools._toolMap.get(snapshotTool.name)).toBe(snapshotTool);
  });

  it('applyTools projects alwaysLoadTools per session without mutating the shared snapshot', () => {
    const snapshotTool = mkTool('srv', 'foo', undefined, false);
    const { view, tools } = mkView(
      { command: 'node', alwaysLoadTools: true } as MCPServerConfig,
      {},
      'A',
    );

    view.applyTools([snapshotTool]);

    const registered = tools._toolMap.get(snapshotTool.name);
    expect(registered).toBeDefined();
    expect(registered!.alwaysLoad).toBe(true);
    expect(registered).not.toBe(snapshotTool);
    expect(snapshotTool.alwaysLoad).toBe(false);
  });

  it('applyTools filters by includeTools', () => {
    const { view, tools } = mkView(nodeCfg({ includeTools: ['only_me'] }));
    view.applyTools([mkTool('srv', 'only_me'), mkTool('srv', 'not_me')]);
    expect(tools.registerTool).toHaveBeenCalledTimes(1);
  });

  it('applyTools continues when one registration fails', () => {
    const toolMap = new Map<string, DiscoveredMCPTool>();
    const tools = {
      getSessionConfig: () => undefined,
      registerTool: vi.fn((tool: DiscoveredMCPTool) => {
        if (tool.serverToolName === 'bad') {
          throw new Error('bad tool');
        }
        toolMap.set(tool.serverToolName, tool);
      }),
      removeMcpToolsByServer: vi.fn(() => {
        toolMap.clear();
      }),
    } as unknown as ToolRegistry & {
      registerTool: ReturnType<typeof vi.fn>;
    };
    const { view } = mkView(cfg, { tools });

    expect(() =>
      view.applyTools([
        mkTool('srv', 'good_before'),
        mkTool('srv', 'bad'),
        mkTool('srv', 'good_after'),
      ]),
    ).not.toThrow();

    expect(tools.registerTool).toHaveBeenCalledTimes(3);
    expect([...toolMap.keys()]).toEqual(['good_before', 'good_after']);
  });

  it('applyPrompts registers all snapshot prompts', () => {
    const { view, prompts } = mkView();
    view.applyPrompts([mkPrompt('p1'), mkPrompt('p2')]);
    expect(prompts.removePromptsByServer).toHaveBeenCalledWith('srv');
    expect(prompts.registerPrompt).toHaveBeenCalledTimes(2);
  });

  it('applyPrompts filters and continues when one registration fails', () => {
    const promptList: string[] = [];
    const prompts = {
      registerPrompt: vi.fn((prompt: DiscoveredMCPPrompt) => {
        if (prompt.name === 'bad') {
          throw new Error('bad prompt');
        }
        promptList.push(prompt.name);
      }),
      removePromptsByServer: vi.fn(() => {
        promptList.length = 0;
      }),
    } as unknown as PromptRegistry & {
      registerPrompt: ReturnType<typeof vi.fn>;
    };
    const { view } = mkView(nodeCfg({ includeTools: ['keep', 'bad'] }), {
      prompts,
    });

    expect(() =>
      view.applyPrompts([mkPrompt('keep'), mkPrompt('skip'), mkPrompt('bad')]),
    ).not.toThrow();

    expect(prompts.registerPrompt).toHaveBeenCalledTimes(2);
    expect(promptList).toEqual(['keep']);
  });

  it('applyResources registers all snapshot resources, calls remove first', () => {
    const { view, resources } = mkView();
    view.applyResources([mkResource('file:///a'), mkResource('file:///b')]);
    expect(resources.removeResourcesByServer).toHaveBeenCalledWith('srv');
    expect(resources.registerResource).toHaveBeenCalledTimes(2);
  });

  it('applyResources([]) is a no-op so pre-existing resources survive — transient-failure guard', () => {
    // An empty snapshot can mean "resources/list failed" (swallowed to []),
    // not "no resources", so it must not wipe the session's resources.
    const { view, resources } = mkView();
    // Pre-populate from an earlier (successful) snapshot.
    view.applyResources([mkResource('file:///a'), mkResource('file:///b')]);
    expect(resources._list).toHaveLength(2);
    resources.removeResourcesByServer.mockClear();
    resources.registerResource.mockClear();

    // A later empty snapshot (transient failure) must preserve them.
    view.applyResources([]);
    expect(resources.removeResourcesByServer).not.toHaveBeenCalled();
    expect(resources.registerResource).not.toHaveBeenCalled();
    expect(resources._list).toHaveLength(2);
  });

  it('applyResources does NOT apply the includeTools/excludeTools filter', () => {
    // A resource's identity is its URI, not a tool name; the tool-name
    // allow/deny filter must not drop resources. Here `includeTools` is
    // restricted to a name that matches no resource URI — all resources
    // must still register.
    const { view, resources } = mkView(
      nodeCfg({ includeTools: ['only_this_tool'] }),
    );
    view.applyResources([mkResource('file:///x'), mkResource('file:///y')]);
    expect(resources.registerResource).toHaveBeenCalledTimes(2);
  });

  it('applyResources continues when one registration fails', () => {
    const registered: string[] = [];
    const resources = {
      registerResource: vi.fn((r: DiscoveredMCPResource) => {
        if (r.uri === 'file:///bad') throw new Error('bad resource');
        registered.push(r.uri);
      }),
      removeResourcesByServer: vi.fn(),
    } as unknown as ResourceRegistry & {
      registerResource: ReturnType<typeof vi.fn>;
    };
    const { view } = mkView(cfg, { resources });
    expect(() =>
      view.applyResources([
        mkResource('file:///good1'),
        mkResource('file:///bad'),
        mkResource('file:///good2'),
      ]),
    ).not.toThrow();
    expect(resources.registerResource).toHaveBeenCalledTimes(3);
    expect(registered).toEqual(['file:///good1', 'file:///good2']);
  });

  it('updateConfig changes filter for subsequent applyTools', () => {
    const { view, tools } = mkView();
    view.applyTools([mkTool('srv', 'foo')]);
    expect(tools.registerTool).toHaveBeenCalledTimes(1);

    // Tighten filter to exclude foo.
    view.updateConfig(nodeCfg({ excludeTools: ['foo'] }));
    view.applyTools([mkTool('srv', 'foo')]);
    // Second apply removes existing first, then filters out foo.
    expect(tools.removeMcpToolsByServer).toHaveBeenCalledTimes(2);
    // No additional registration (still 1 from before).
    expect(tools.registerTool).toHaveBeenCalledTimes(1);
  });

  it('updateConfig detects metadata mutated in place on the same config object', () => {
    const mutableConfig = {
      command: 'node',
      includeTools: ['foo'],
    } as MCPServerConfig;
    const { view, tools } = mkView(mutableConfig);

    (mutableConfig as { includeTools?: string[] }).includeTools = ['bar'];

    expect(view.updateConfig(mutableConfig)).toBe(true);
    view.applyTools([mkTool('srv', 'foo'), mkTool('srv', 'bar')]);
    expect(tools.registerTool).toHaveBeenCalledOnce();
    expect(tools.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ serverToolName: 'bar' }),
    );
  });

  it('applyTools stays total on malformed filter shapes, matching the key', () => {
    // A malformed include list coerces to an empty allowlist (allow none),
    // exactly as `mcpSessionMetadataKey` keys it — nothing throws.
    const { view, tools } = mkView({
      command: 'node',
      includeTools: [123],
    } as unknown as MCPServerConfig);
    expect(() => view.applyTools([mkTool('srv', 'foo')])).not.toThrow();
    expect(tools.registerTool).not.toHaveBeenCalled();

    // A malformed exclude list coerces to no exclusions.
    const excludeMalformed = {
      command: 'node',
      excludeTools: 'x',
    } as unknown as MCPServerConfig;
    const second = mkView(excludeMalformed);
    expect(() => second.view.applyTools([mkTool('srv', 'x')])).not.toThrow();
    expect(second.tools.registerTool).toHaveBeenCalledTimes(1);

    // updateConfig accepts the same malformed shapes without throwing.
    expect(() => view.updateConfig(excludeMalformed)).not.toThrow();
  });

  it('a stale view teardown preserves a successor view and its registrations', () => {
    const { tools, prompts, resources } = mkRegistries();
    const oldView = new SessionMcpView(
      tools,
      prompts,
      resources,
      'sid',
      'srv',
      cfg,
    );
    const newView = new SessionMcpView(
      tools,
      prompts,
      resources,
      'sid',
      'srv',
      cfg,
    );
    oldView.applyTools([mkTool('srv', 'old')]);
    oldView.applyPrompts([mkPrompt('old')]);
    oldView.applyResources([mkResource('file:///old')]);
    newView.applyTools([mkTool('srv', 'new')]);
    newView.applyPrompts([mkPrompt('new')]);
    newView.applyResources([mkResource('file:///new')]);

    oldView.teardown();

    expect(
      [...tools._toolMap.values()].map((tool) => tool.serverToolName),
    ).toEqual(['new']);
    expect(prompts._list.map((prompt) => prompt.name)).toEqual(['new']);
    expect(resources._list.map((resource) => resource.uri)).toEqual([
      'file:///new',
    ]);
    newView.teardown();
    expect(tools._toolMap.size).toBe(0);
    expect(prompts._list).toEqual([]);
    expect(resources._list).toEqual([]);
  });

  it('teardown drops all three registries (idempotent across calls)', () => {
    const { view, tools, prompts, resources } = mkView();
    view.applyTools([mkTool('srv', 'foo')]);
    view.applyPrompts([mkPrompt('p1')]);
    view.applyResources([mkResource('file:///a')]);

    view.teardown();
    view.teardown(); // idempotent

    expect(tools.removeMcpToolsByServer).toHaveBeenLastCalledWith('srv');
    expect(prompts.removePromptsByServer).toHaveBeenLastCalledWith('srv');
    expect(resources.removeResourcesByServer).toHaveBeenLastCalledWith('srv');
  });
});
