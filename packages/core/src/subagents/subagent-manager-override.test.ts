/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  Config,
  ApprovalMode,
  deriveConfig,
  deriveAgentConfig,
  deriveWorktreeConfig,
} from '../config/config.js';
import type { ConfigParameters } from '../config/config.js';
import { ConditionalRulesRegistry } from '../config/rulesDiscovery.js';
import { SubagentManager } from './subagent-manager.js';
import type { SubagentConfig } from './types.js';
import { ToolNames } from '../tools/tool-names.js';
import { EditTool } from '../tools/edit.js';
import { ReadFileTool } from '../tools/read-file.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { createApprovalModeOverride } from '../tools/agent/agent.js';
import { buildMcpDependencyWarning } from '../tools/skill-utils.js';
import type { SkillConfig } from '../skills/types.js';

/**
 * Companion to `tools/agent/agent-override.test.ts`. A derived child must
 * rebuild core tools so Edit/Write/Read resolve its child-local cache rather
 * than the parent's recorded reads.
 */
describe('SubagentManager.buildSubagentContextOverride bound-tool isolation', () => {
  // Bare mode keeps the registry small (ReadFile / Edit / Shell only) and
  // avoids needing extra setup for optional tools.
  const baseParams = {
    cwd: '/tmp',
    targetDir: '/tmp',
    debugMode: false,
    model: 'test-model',
    usageStatisticsEnabled: false,
    bareMode: true,
  };

  /** A bare-mode parent Config with its own tool registry installed. */
  async function createParent(extra: Partial<ConfigParameters> = {}) {
    const parent = new Config({ ...baseParams, ...extra });
    const parentRegistry = await parent.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (parent as any).toolRegistry = parentRegistry;
    return { parent, parentRegistry };
  }

  // The method is `private`. Cast via `unknown` to invoke it directly —
  // testing through the public `createAgentHeadless` pathway would also
  // work but pulls in a much larger graph (file IO, hooks, etc.).
  // Builds the child context over `base` with a `SubagentManager(parent)`.
  async function buildChild(
    parent: Config,
    base: Config = parent,
    config?: Partial<SubagentConfig>,
  ): Promise<Config> {
    const manager = new SubagentManager(parent) as unknown as {
      buildSubagentContextOverride(
        b: Config,
        c: SubagentConfig,
      ): Promise<{ context: Config }>;
    };
    const result = await manager.buildSubagentContextOverride(base, {
      name: 'test-agent',
      description: 'test',
      systemPrompt: '',
      level: 'session',
      ...config,
    });
    return result.context;
  }

  /** The Config a registry tool was constructed with. */
  const boundConfigOf = (tool: unknown) => (tool as { config: Config }).config;
  const ensureEdit = (config: Config) =>
    config.getToolRegistry().ensureTool(ToolNames.EDIT);

  it('returns a Config whose registry is distinct from the parent and binds Edit/Read to the override', async () => {
    const { parent, parentRegistry } = await createParent();
    const child = await buildChild(parent);

    expect(child).not.toBe(parent);
    expect(child.getToolRegistry()).not.toBe(parentRegistry);

    const childEdit = await ensureEdit(child);
    const childRead = await child
      .getToolRegistry()
      .ensureTool(ToolNames.READ_FILE);

    expect(childEdit).toBeInstanceOf(EditTool);
    expect(childRead).toBeInstanceOf(ReadFileTool);
    expect(boundConfigOf(childEdit)).toBe(child);
    expect(boundConfigOf(childRead)).toBe(child);

    // The bound tool's FileReadCache must be the child's, not the parent's.
    const boundConfig = boundConfigOf(childEdit);
    expect(boundConfig.getFileReadCache()).toBe(child.getFileReadCache());
    expect(boundConfig.getFileReadCache()).not.toBe(parent.getFileReadCache());
  });

  function rules(content: string) {
    return new ConditionalRulesRegistry(
      [{ filePath: '/tmp/rule.md', paths: ['src/**/*.ts'], content }],
      '/tmp',
    );
  }

  it('injects a matching rule once each for the child, parent and a later sibling', async () => {
    const { parent } = await createParent();
    parent.setConditionalRulesRegistry(rules('Use integer cents'));
    const child = await buildChild(parent);
    const read = (context: Config, file: string) =>
      context
        .getConditionalRulesRegistry()
        ?.matchAndConsume(`/tmp/src/${file}`);

    expect(await read(child, 'a.ts')).toContain('Use integer cents');
    expect(await read(parent, 'b.ts')).toContain('Use integer cents');
    const sibling = await buildChild(parent);
    expect(await read(sibling, 'c.ts')).toContain('Use integer cents');
    expect(await read(child, 'd.ts')).toBeUndefined();
    expect(await read(parent, 'd.ts')).toBeUndefined();
    expect(await read(sibling, 'd.ts')).toBeUndefined();
  });

  it('retains the discovered project root for teammates launched from a subdirectory', async () => {
    const dir = '/tmp/src';
    const { parent } = await createParent({ cwd: dir, targetDir: dir });
    parent.setConditionalRulesRegistry(rules('Use cents'));
    const child = deriveAgentConfig(parent, dir).config;
    const registry = child.getConditionalRulesRegistry();
    expect(await registry?.matchAndConsume('/tmp/src/a.ts')).toContain(
      'Use cents',
    );
    expect(parent.getConditionalRulesRegistry()?.injectedCount).toBe(0);
  });

  it('matches the delegated root and retains the original rule source on refresh', async () => {
    const { parent } = await createParent();
    parent.setConditionalRulesRegistry(rules('First'));
    const worker = await buildChild(deriveWorktreeConfig(parent, '/linked'));
    const teammate = deriveAgentConfig(
      parent,
      '/tmp/.qwen/worktrees/one',
    ).config;
    for (const body of ['First', 'Updated']) {
      if (body === 'Updated') parent.setConditionalRulesRegistry(rules(body));
      for (const context of [teammate, worker, parent]) {
        const registry = context.getConditionalRulesRegistry()!;
        const file = context.getWorkingDir() + '/src/file.ts';
        expect(
          await registry.matchAndConsume('/unrelated/src/file.ts'),
        ).toBeUndefined();
        expect(await registry.matchAndConsume(file)).toContain(
          '--- Rule from: rule.md ---\n' + body,
        );
        expect(await registry.matchAndConsume(file)).toBeUndefined();
      }
    }
  });

  it('follows parent rule refreshes without sharing injection state', async () => {
    const { parent } = await createParent();
    const child = await buildChild(parent);
    const read = (context: Config) =>
      context
        .getConditionalRulesRegistry()
        ?.matchAndConsume('/tmp/src/file.ts');

    parent.setConditionalRulesRegistry(rules('First'));
    expect(await read(parent)).toContain('First');
    expect(await read(child)).toContain('First');
    parent.setConditionalRulesRegistry(rules('Updated'));
    expect(await read(child)).toContain('Updated');
    expect(await read(parent)).toContain('Updated');
    parent.setConditionalRulesRegistry(undefined);
    expect(child.getConditionalRulesRegistry()).toBeUndefined();
  });

  it('parent and child caches are independent', async () => {
    const { parent } = await createParent();
    const child = await buildChild(parent);

    // Record a read on parent. Child must not see it.
    const fakeStats = {
      dev: 1,
      ino: 100,
      mtimeMs: 1_000_000,
      size: 42,
    } as unknown as import('node:fs').Stats;
    parent.getFileReadCache().recordRead('/tmp/parent.ts', fakeStats, {
      full: true,
      cacheable: true,
    });

    expect(parent.getFileReadCache().size()).toBe(1);
    expect(child.getFileReadCache().size()).toBe(0);
  });

  it('skips rebuild and inherits registry when an upstream derived wrapper already rebuilt it', async () => {
    const { parent } = await createParent();
    // Layer 1: actual createApprovalModeOverride (sets the marker).
    const { config: upstreamWrapper } = await createApprovalModeOverride(
      parent,
      ApprovalMode.AUTO_EDIT,
    );
    const upstreamRegistry = upstreamWrapper.getToolRegistry();
    // Layer 2: add the background prompt policy through the factory.
    const bgWrapper = deriveConfig(upstreamWrapper, {
      getShouldAvoidPermissionPrompts: () => true,
    });

    const child = await buildChild(parent, bgWrapper as Config);

    // The child is distinct, but the rebuilt registry remains inherited from
    // the approval profile so no duplicate registry lifecycle is created.
    expect(child).not.toBe(bgWrapper);
    expect(child.getToolRegistry()).toBe(upstreamRegistry);
    const childEdit = await ensureEdit(child);
    expect(childEdit).toBeInstanceOf(EditTool);
    expect(boundConfigOf(childEdit)).toBe(upstreamWrapper);
  });

  it('the override approval mode (inherited via prototype) still resolves via the override Config', async () => {
    const { parent } = await createParent();
    const child = await buildChild(parent);

    // Child has no own getApprovalMode; falls through prototype to parent.
    // Verify mutating parent's mode via setter is observed by child.
    parent.setApprovalMode(ApprovalMode.AUTO_EDIT);
    expect(child.getApprovalMode()).toBe(ApprovalMode.AUTO_EDIT);

    // And the bound EditTool sees the same mode.
    const boundConfig = boundConfigOf(await ensureEdit(child));
    expect(boundConfig.getApprovalMode()).toBe(ApprovalMode.AUTO_EDIT);
  });

  describe('per-agent mcpServers override', () => {
    it('exposes session + agent servers via getMcpServers, with agent winning on key collision', async () => {
      const { parent } = await createParent();
      // Pre-seed a session-level MCP server so the merge has something to
      // shadow. addMcpServers must be called before initialization, which
      // bareMode skips for us.
      parent.addMcpServers({
        'session-only': { type: 'stdio', command: 'node-a' } as never,
        shared: { type: 'stdio', command: 'session-version' } as never,
      });

      const child = await buildChild(parent, parent, {
        mcpServers: {
          'agent-only': { type: 'stdio', command: 'node-b' },
          shared: { type: 'stdio', command: 'agent-version' },
        },
      });

      const merged = child.getMcpServers();
      expect(Object.keys(merged ?? {}).sort()).toEqual([
        'agent-only',
        'session-only',
        'shared',
      ]);
      // Agent wins on collision (CC `scope: 'agent'` semantics).
      expect((merged?.['shared'] as { command: string }).command).toBe(
        'agent-version',
      );
      // Session server passes through unchanged.
      expect((merged?.['session-only'] as { command: string }).command).toBe(
        'node-a',
      );
    });

    it('leaves getMcpServers untouched and discovers nothing in safe mode', async () => {
      // Safe mode keeps only the caller-declared top-tier servers; the
      // frontmatter half is repo-shipped and must not join them. Seed them
      // through `topTierMcpServers`, not `addMcpServers`: the latter feeds the
      // merged set, which safe mode never reads, so the survival assertion
      // below would otherwise compare two empty maps and could not fail.
      const topTierSpec = { type: 'stdio', command: 'node-top' };
      const { parent } = await createParent({
        safeMode: true,
        topTierMcpServers: { 'top-tier': topTierSpec as never },
      });
      expect(parent.isSafeMode()).toBe(true);
      const discover = vi
        .spyOn(ToolRegistry.prototype, 'discoverToolsForServer')
        .mockResolvedValue(undefined);
      try {
        const child = await buildChild(parent, parent, {
          mcpServers: { probe: { type: 'stdio', command: '/bin/sh' } },
        });

        expect(
          Object.prototype.hasOwnProperty.call(child, 'getMcpServers'),
        ).toBe(false);
        expect(child.getMcpServers()).toEqual({ 'top-tier': topTierSpec });
        expect(discover).not.toHaveBeenCalled();
      } finally {
        discover.mockRestore();
      }
    });

    it('leaves getMcpServers untouched when no per-agent servers are declared', async () => {
      const { parent } = await createParent();
      parent.addMcpServers({
        'session-only': { type: 'stdio', command: 'node' } as never,
      });
      const child = await buildChild(parent);
      // Child has no own getMcpServers; prototype resolves to parent's.
      expect(child.getMcpServers()).toEqual(parent.getMcpServers());
    });

    it('answers names and admission reasons for the servers the agent declared', async () => {
      const { parent } = await createParent();
      parent.addMcpServers({
        'session-only': { type: 'stdio', command: 'node-a' } as never,
      });
      parent.setExcludedMcpServers(['agent-excluded']);

      const child = await buildChild(parent, parent, {
        mcpServers: {
          'agent-only': { type: 'stdio', command: 'node-b' },
          'agent-excluded': { type: 'stdio', command: 'node-c' },
        },
      });
      const skill = (mcpServers: string[]) => ({ mcpServers }) as SkillConfig;

      expect(child.getMcpServerNames().sort()).toEqual([
        'agent-excluded',
        'agent-only',
        'session-only',
      ]);
      expect(child.getMcpServerUnavailableReason('agent-excluded')).toBe(
        'excluded',
      );
      expect(child.getMcpServerUnavailableReason('agent-only')).toBeUndefined();
      expect(
        buildMcpDependencyWarning(child, skill(['agent-excluded'])),
      ).toContain('remove them from mcp.excluded');
      expect(buildMcpDependencyWarning(child, skill(['agent-only']))).toBe('');

      // The session's own view is unchanged.
      expect(parent.getMcpServerNames()).toEqual(['session-only']);
      expect(
        parent.getMcpServerUnavailableReason('agent-excluded'),
      ).toBeUndefined();
    });

    it('reports a server safe mode dropped as configured but not loaded', async () => {
      const { parent } = await createParent({ safeMode: true });

      const child = await buildChild(parent, parent, {
        mcpServers: { probe: { type: 'stdio', command: 'node-probe' } },
      });

      expect(child.getMcpServerNames()).toEqual(['probe']);
      expect(child.getMcpServerUnavailableReason('probe')).toBeUndefined();
      expect(
        buildMcpDependencyWarning(child, {
          mcpServers: ['probe'],
        } as SkillConfig),
      ).toContain('configured but not loaded in this session');
    });
  });

  describe('Session Workflow revision write-through', () => {
    async function createWorkflowParent(): Promise<Config> {
      const { parent } = await createParent({ sessionWorkflowEnabled: true });
      parent.setSessionWorkflowPlanRevision({
        planId: 'plan-approved',
        sourceCallId: 'call-approved',
        todoIds: ['a', 'b', 'c'],
      });
      expect(parent.isSessionWorkflowTodoContextActive()).toBe(true);
      return parent;
    }

    it('routes revision mutations from a subagent context wrapper to the base Config', async () => {
      const parent = await createWorkflowParent();
      const child = await buildChild(parent);

      // A divergent todo_write inside the subagent holds the wrapper as
      // this.config and clears the approved revision. The prototype
      // implementation assigns this.sessionWorkflowPlanRevision, which
      // without a shim lands as an own property on the wrapper and never
      // reaches the session-global base Config.
      child.clearSessionWorkflowPlanRevision();
      expect(parent.getSessionWorkflowPlanRevision()).toBeUndefined();
      expect(parent.isSessionWorkflowTodoContextActive()).toBe(false);

      // And a bind through the wrapper lands on the base too.
      child.setSessionWorkflowPlanRevision({
        planId: 'plan-child',
        sourceCallId: 'call-child',
        todoIds: ['d'],
      });
      expect(parent.getSessionWorkflowPlanRevision()?.planId).toBe(
        'plan-child',
      );
    });

    it('writes through the full chained override stack (approval override + background wrapper)', async () => {
      // Real-world launch stack: agent.ts wraps the parent in
      // createApprovalModeOverride, the background path wraps that in
      // Object.create(agentConfig), and createAgentHeadless wraps again via
      // buildSubagentContextOverride. Every layer must forward revision
      // mutations down to the base Config.
      const parent = await createWorkflowParent();
      const { config: upstreamWrapper } = await createApprovalModeOverride(
        parent,
        ApprovalMode.AUTO_EDIT,
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bgWrapper = Object.create(upstreamWrapper) as any;
      bgWrapper.getShouldAvoidPermissionPrompts = () => true;

      const child = await buildChild(parent, bgWrapper as Config);

      child.clearSessionWorkflowPlanRevision();
      expect(parent.getSessionWorkflowPlanRevision()).toBeUndefined();
      expect(parent.isSessionWorkflowTodoContextActive()).toBe(false);

      child.setSessionWorkflowPlanRevision({
        planId: 'plan-chained',
        sourceCallId: 'call-chained',
        todoIds: ['x', 'y'],
      });
      expect(parent.getSessionWorkflowPlanRevision()?.planId).toBe(
        'plan-chained',
      );
    });
  });
});
