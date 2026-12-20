/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createEmptyLoadedSettings } from '@qwen-code/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  Config,
  WORKFLOWS_DISABLE_ENV,
  ToolRegistry,
  WorkflowTool,
  ActivateSkillTool,
  buildWorkflowCommandPrompt,
  setConfigHomeDirOverride,
} from '@qwen-code/core';
import { SkillCommandLoader } from './SkillCommandLoader.js';
import { CommandKind } from '../ui/commands/types.js';
import { WorkflowCommandLoader } from './WorkflowCommandLoader.js';

describe('WorkflowCommandLoader', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-command-'));
    setConfigHomeDirOverride(path.join(tmpDir, 'config'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setConfigHomeDirOverride(undefined);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('loads saved workflows and keeps built-in deep research user-invocable', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const workflowsDir = path.join(projectRoot, '.qwen', 'workflows');
    await fs.mkdir(workflowsDir, { recursive: true });
    await fs.writeFile(
      path.join(workflowsDir, 'audit.js'),
      'export const meta = { name: "audit", description: "Audit repo" };',
    );

    const config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'workflow-command-metadata',
      targetDir: projectRoot,
      cwd: projectRoot,
      debugMode: false,
      model: 'test-model',
    });
    vi.spyOn(config, 'isSkillsSupportEnabled').mockReturnValue(true);
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new WorkflowTool(config));
    registry.registerTool(new ActivateSkillTool(config));
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const manager = config.getSkillManager();
    manager.setEnabledBuiltinSkills(['workflow-authoring', 'deep-research']);
    await manager.discoverSkills({ config });
    const loader = new WorkflowCommandLoader(config);

    const commands = await loader.loadCommands(new AbortController().signal);
    const command = commands.find((item) => item.name === 'audit');

    expect(command).toMatchObject({
      name: 'audit',
      description: 'Audit repo (dynamic workflow)',
      kind: CommandKind.WORKFLOW,
      hasUserSpecifiedDescription: true,
      progressMessage: 'running dynamic workflow',
      source: 'project',
      loadedFrom: 'skills',
      autoExecute: true,
      argumentHint: '[args]',
    });
    expect(command?.isSafeConcurrent).toBeUndefined();

    const result = await command?.action?.({} as never, 'src/core');
    expect(result).toEqual({
      type: 'submit_prompt',
      content: expect.stringContaining(
        'Invoke: Workflow({ name: "audit", args: "src/core" })',
      ),
      skillActivation: {
        skillName: 'audit',
        activationSource: 'slash_command',
      },
    });
    expect(manager.getUsageScore('audit')).toBeGreaterThan(0);

    expect(
      manager.getModelVisibleSkills().map((skill) => skill.name),
    ).not.toContain('deep-research');
    const modelActivation = await registry
      .getTool('Skill')!
      .build({ skill: 'deep-research' })
      .execute(new AbortController().signal);
    expect(modelActivation.error).toMatchObject({
      type: 'policy_violation',
      message: expect.stringContaining('disable-model-invocation'),
    });

    const deepResearch = commands.find((item) => item.name === 'deep-research');
    expect(await deepResearch?.action?.({} as never, 'Compare sources')).toEqual({
      type: 'submit_prompt',
      content: expect.stringContaining(
        'Invoke: Workflow({ name: "deep-research", args: "Compare sources" })',
      ),
      skillActivation: {
        skillName: 'deep-research',
        activationSource: 'slash_command',
      },
    });

    vi.stubEnv(WORKFLOWS_DISABLE_ENV, 'true');
    expect(await loader.loadCommands(new AbortController().signal)).toEqual([]);
    await manager.discoverSkills({ config });
    expect(manager.getSkill('audit')).toBeNull();
    expect(manager.getSkill('workflow-authoring')).toBeNull();
  });

  it('builds a prompt without args for no-argument invocations', () => {
    expect(buildWorkflowCommandPrompt({
      name: 'audit',
      description: 'Audit repository changes',
      source: 'project',
    }, '   ')).toBe(
      'Run the "audit" workflow.\n\nAudit repository changes\n\nInvoke: Workflow({ name: "audit" })',
    );
  });

  it(
    'reports a workflow slash activation through the Skill hook lifecycle',
    async () => {
      const skill = {
        name: 'audit',
        description: 'Audit repository',
        source: 'project',
        location: '/skills/audit/SKILL.md',
        workflow: {
          name: 'audit',
          description: 'Audit repository',
          source: 'project'
        },
      };
      const post = vi.fn(async (..._args: unknown[]) => ({}));
      const pre = vi.fn(async () => ({}));
      const recordUsage = vi.fn(async () => {});
      const config = {
        waitForSkillState: async () => {},
        assertSkillStateCurrent: () => {},
        isSkillsSupportEnabled: () => true,
        getSkillManager: () => ({
          isAdminEnabled: () => true,
          getDisplayableSkills: () => [skill],
          getSkill: () => skill,
          getSkillState: () => ({ state: 'on' }),
          recordUsage,
        }),
        getHookSystem: () => ({
          firePreToolUseEvent: pre,
          firePostToolUseEvent: post
        }),
        getToolRegistry: () => ({ getFunctionDeclarations: () => [] }),
        getModel: () => 'test-model',
      };
      const commands = await new WorkflowCommandLoader(
        config as never).loadCommands(new AbortController().signal);
      expect(await commands[0].action!(
        {} as never,
        'src'
      )).toMatchObject({
        type: 'submit_prompt',
        content: expect.stringContaining(
          'Invoke: Workflow({ name: "audit", args: "src" })'),
      });
      expect(recordUsage).toHaveBeenCalledExactlyOnceWith('audit');
      expect(pre).toHaveBeenCalledOnce();
      expect(post.mock.calls[0][9]).toMatchObject({ skill_type: 'workflow' });
      expect(post.mock.calls[0][11]).toMatchObject({
        extensionExecution: { name: 'audit', status: 'success' },
        extensionFeatures: { activationSource: 'slash_command' },
      });
    }
  );

  it('expands existing metadata and preserves the slash args representation', () => {
    const entry = {
      name: 'audit',
      source: 'project' as const,
      description: 'Audit repository changes',
      whenToUse: 'Review a patch',
      phases: [{ title: 'Review', detail: 'Inspect changed files' }],
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    };
    const prompt = buildWorkflowCommandPrompt(entry, '{"path":"src"}', true);
    expect(prompt).toContain('\n\nAudit repository changes');
    expect(prompt).toContain('\n\nReview a patch');
    expect(prompt).toContain('- Review: Inspect changed files');
    expect(prompt).toContain(
      `Args schema: ${JSON.stringify(entry.inputSchema)}`,
    );
    expect(prompt).toContain(
      'Invoke: Workflow({ name: "audit", args: "{\\"path\\":\\"src\\"}" })',
    );
    expect(prompt).toContain(
      'If the user asks you to modify this workflow or write a new script, load the `workflow-authoring` skill first.',
    );
    expect(buildWorkflowCommandPrompt(entry, '', false)).not.toContain(
      'load workflow-authoring',
    );
  });

  it('uses the same expanded command on every Workflow entry point', async () => {
    const config = new Config({
      loadedSettings: createEmptyLoadedSettings(), sessionId: 'cli-workflow-test', targetDir: tmpDir, cwd: tmpDir, debugMode: false, model: 'test-model', interactive: true });
    vi.spyOn(config, 'isSkillsSupportEnabled').mockReturnValue(true);
    const registry = new ToolRegistry(config, true);
    registry.registerTool(new WorkflowTool(config));
    registry.registerTool(new ActivateSkillTool(config));
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const dir = path.join(tmpDir, '.qwen', 'workflows');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'audit.js'), 'export const meta = { name: "audit", description: "Audit" }; return 42;');
    const manager = config.getSkillManager();
    manager.setEnabledBuiltinSkills(['workflow-authoring']);
    await manager.discoverSkills({ config });
    const commands = await new WorkflowCommandLoader(config).loadCommands(new AbortController().signal);
    const command = commands.find(item => item.name === 'audit')!;
    const entry = { name: 'audit', description: 'Audit', source: 'project' as const };
    expect(await command.action!({} as never, 'the topic')).toEqual({ type: 'submit_prompt', content: buildWorkflowCommandPrompt(entry, 'the topic', true), skillActivation: { skillName: 'audit', activationSource: 'slash_command' } });
    expect((await new SkillCommandLoader(config).loadCommands(new AbortController().signal)).map(item => item.name)).not.toContain('audit');
    await manager.discoverSkills({ config, resourceSkills: [{ name: 'audit', description: 'File Skill', body: 'Instructions', location: '/tmp/skill/SKILL.md', skillRoot: '/tmp/skill', source: 'user' }] });
    expect((await new WorkflowCommandLoader(config).loadCommands(new AbortController().signal)).map(item => item.name)).not.toContain('audit');
    expect((await new SkillCommandLoader(config).loadCommands(new AbortController().signal)).map(item => item.name).filter(name => name === 'audit')).toHaveLength(1);
  });

  it.each(['slash', 'Skill'] as const)(
    'shares persisted usage and minute deduplication when %s invokes the workflow first',
    async (first) => {
      const config = new Config({
        loadedSettings: createEmptyLoadedSettings(),
        sessionId: 'workflow-slash-usage',
        targetDir: tmpDir,
        cwd: tmpDir,
        debugMode: false,
        model: 'test-model',
        interactive: true,
      });
      vi.spyOn(config, 'isSkillsSupportEnabled').mockReturnValue(true);
      const registry = new ToolRegistry(config, true);
      registry.registerTool(new WorkflowTool(config));
      registry.registerTool(new ActivateSkillTool(config));
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      const dir = path.join(tmpDir, '.qwen', 'workflows');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'audit.js'),
        'export const meta = { name: "audit", description: "Audit" }; return 42;',
      );
      const manager = config.getSkillManager();
      await manager.discoverSkills({ config });
      const signal = new AbortController().signal;
      const commands = await new WorkflowCommandLoader(config).loadCommands(
        signal,
      );
      const command = commands.find((item) => item.name === 'audit')!;
      const invoke = {
        slash: async () => {
          expect(await command.action!({} as never, '')).toMatchObject({
            type: 'submit_prompt',
            content: expect.stringContaining('Run the "audit" workflow.'),
          });
        },
        Skill: async () => {
          const result = await registry
            .getTool('Skill')!
            .build({ skill: 'audit' })
            .execute(signal);
          expect(result.error).toBeUndefined();
          expect(result.newMessages).toEqual([
            expect.objectContaining({
              content: expect.stringContaining('Run the "audit" workflow.'),
            }),
          ]);
        },
      };
      const usageFile = path.join(tmpDir, 'config', 'skill-usage.json');
      const readUsage = async () =>
        JSON.parse(await fs.readFile(usageFile, 'utf8'));
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const second = first === 'slash' ? 'Skill' : 'slash';
      expect(manager.getUsageScore('audit')).toBe(0);

      await invoke[first]();
      expect(await readUsage()).toEqual({
        audit: { usageCount: 1, lastUsedAt: now },
      });
      expect(manager.getUsageScore('audit')).toBe(1);

      clock.mockReturnValue(now + 59_999);
      await invoke[second]();
      expect(await readUsage()).toEqual({
        audit: { usageCount: 1, lastUsedAt: now },
      });

      clock.mockReturnValue(now + 60_000);
      await invoke[second]();
      expect(await readUsage()).toEqual({
        audit: { usageCount: 2, lastUsedAt: now + 60_000 },
      });
      expect(manager.getUsageScore('audit')).toBe(2);
    },
  );

  it('exposes plugin workflow metadata on slash commands', async () => {
    const projectRoot = path.join(tmpDir, 'project');
    const pluginRoot = path.join(tmpDir, 'plugins', 'quality');
    const workflowsDir = path.join(pluginRoot, 'workflows');
    await fs.mkdir(workflowsDir, { recursive: true });
    await fs.writeFile(
      path.join(workflowsDir, 'audit.js'),
      `export const meta = {
        name: "audit",
        description: "Plugin audit",
        whenToUse: "Use for plugin audits"
      };`,
    );

    const loader = new WorkflowCommandLoader({
      getSkillManager: () => ({
        isAdminEnabled: () => true,
        getDisplayableSkills: () => [{
          workflow: {
            name: 'quality:audit',
            description: 'Plugin audit',
            whenToUse: 'Use for plugin audits',
            source: 'plugin',
            pluginName: 'quality',
          },
        }],
      }),
      getSessionArtifactProjectRoot: () => projectRoot,
      getEnabledPlugins: () => [
        {
          name: 'quality',
          path: pluginRoot,
          repository: 'marketplace',
          manifest: { name: 'quality', version: '1.0.0' },
        },
      ],
    } as never);

    const commands = await loader.loadCommands(new AbortController().signal);
    expect(
      commands.find((item) => item.name === 'quality:audit'),
    ).toMatchObject({
      name: 'quality:audit',
      description: 'Plugin audit (dynamic workflow)',
      whenToUse: 'Use for plugin audits',
      source: 'plugin',
      loadedFrom: 'plugin',
      workflow: {
        source: 'plugin',
        pluginName: 'quality',
        pluginRepository: 'marketplace',
        pluginPath: pluginRoot,
        pluginManifest: { name: 'quality', version: '1.0.0' },
      },
    });
  });
});
