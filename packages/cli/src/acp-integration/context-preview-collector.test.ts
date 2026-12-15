/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, SkillConfig } from '@qwen-code/qwen-code-core';
import { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import { buildSkillLlmContent } from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  collectSessionContextPreview,
  ContextPreviewNotFoundError,
  handleSessionContextPreviewExtMethod,
} from './context-preview-collector.js';

describe('context-preview-collector', () => {
  let tmpDir: string;
  let projectRoot: string;
  let memoryBaseDir: string;
  const originalMemoryBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  const originalMemoryLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctx-preview-collector-'));
    projectRoot = path.join(tmpDir, 'repo');
    memoryBaseDir = path.join(tmpDir, 'mem-base');
    await fs.mkdir(path.join(projectRoot, '.qwen', 'skills'), {
      recursive: true,
    });
    await fs.mkdir(memoryBaseDir, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = memoryBaseDir;
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    clearAutoMemoryRootCache();
  });

  afterEach(async () => {
    if (originalMemoryBaseDir === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBaseDir;
    }
    if (originalMemoryLocal === undefined) {
      delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    } else {
      process.env['QWEN_CODE_MEMORY_LOCAL'] = originalMemoryLocal;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeSkillFile(
    dir: string,
    name: string,
    description: string,
    body: string,
  ): Promise<string> {
    const skillDir = path.join(dir, name);
    const filePath = path.join(skillDir, 'SKILL.md');
    const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
    return fs
      .mkdir(skillDir, { recursive: true })
      .then(() => fs.writeFile(filePath, content, 'utf8'))
      .then(() => filePath);
  }

  function createMockConfig(
    overrides: Partial<Record<string, unknown>> = {},
  ): Config {
    const projectSkillsDir = path.join(projectRoot, '.qwen', 'skills');
    const base = {
      getProjectRoot: () => projectRoot,
      getWorkingDir: () => projectRoot,
      isTrustedFolder: () => true,
      getActiveExtensions: () => [],
      isSkillEnabled: () => true,
      getSkillManager: () => ({
        listSkills: async () => [],
        getSkillsBaseDirs: (level: string) =>
          level === 'project' ? [projectSkillsDir] : [],
      }),
      getToolRegistry: () => ({
        getTool: () => undefined,
        getAllTools: () => [],
        getFunctionDeclarations: () => [],
      }),
      getManagedAutoMemoryEnabled: () => true,
      getMemoryRecallMode: () => 'legacy',
      getTeamMemoryEnabled: () => true,
      getProjectMemoryOwner: () => ({
        cwd: projectRoot,
        memoryBaseDir,
      }),
      getAutoMemoryPrompt: () =>
        '# SECRET INTERNAL AUTO MEMORY SYSTEM POLICY DO NOT EXPOSE',
      getAutoMemoryContext: () => '',
      ...overrides,
    };
    return base as unknown as Config;
  }

  it('separates loaded skill snapshot from an edited on-disk current source', async () => {
    const skillsDir = path.join(projectRoot, '.qwen', 'skills');
    const filePath = await makeSkillFile(
      skillsDir,
      'alpha',
      'Alpha skill description',
      'Original loaded instructions v1.',
    );
    const skillConfig: SkillConfig = {
      name: 'alpha',
      description: 'Alpha skill description',
      level: 'project',
      filePath,
      body: 'Original loaded instructions v1.',
    };
    const config = createMockConfig({
      getSkillManager: () => ({
        listSkills: async () => [skillConfig],
        getSkillsBaseDirs: (level: string) =>
          level === 'project' ? [skillsDir] : [],
      }),
    });
    const loadedLlmContent = buildSkillLlmContent(
      path.dirname(filePath),
      'Original loaded instructions v1.',
      skillConfig,
      config,
    );
    const loadedMap = new Map([[loadedLlmContent, 'alpha']]);
    (config as unknown as Record<string, unknown>)['getToolRegistry'] = () => ({
      getTool: (name: string) =>
        name === ToolNames.SKILL
          ? { getLoadedSkillContentNames: () => loadedMap }
          : undefined,
      getAllTools: () => [],
      getFunctionDeclarations: () => [],
    });

    // Edit SKILL.md on disk AFTER the session loaded v1.
    await makeSkillFile(
      skillsDir,
      'alpha',
      'Alpha skill description',
      'Updated disk instructions v2.',
    );

    const status = await collectSessionContextPreview(
      config,
      'sess-1',
      { kind: 'skill', name: 'alpha' },
      { trusted: true },
    );

    expect(status.preview.kind).toBe('skill');
    if (status.preview.kind !== 'skill') throw new Error('expected skill');
    expect(status.preview.loaded).toBe(true);
    expect(status.preview.loadedBody?.evidence).toBe('loaded_snapshot');
    expect(status.preview.loadedBody?.content).toContain(
      'Original loaded instructions v1.',
    );
    expect(status.preview.loadedBody?.content).not.toContain(
      'Updated disk instructions v2.',
    );
    expect(status.preview.loadedBody?.differsFromCurrentSource).toBe(true);
    expect(status.preview.currentSource.allowed).toBe(true);
    if (!status.preview.currentSource.allowed)
      throw new Error('expected allowed');
    expect(status.preview.currentSource.evidence).toBe('current_source');
    expect(status.preview.currentSource.differsFromLoaded).toBe(true);
    expect(status.preview.currentSource.content).toContain(
      'Updated disk instructions v2.',
    );
    expect(status.preview.currentSource.displayPath).toBe(
      '.qwen/skills/alpha/SKILL.md',
    );
  });

  it('never treats disk source as loaded for an unloaded skill, and blocks untrusted workspaces and bundled sources', async () => {
    const skillsDir = path.join(projectRoot, '.qwen', 'skills');
    const projectFile = await makeSkillFile(
      skillsDir,
      'beta',
      'Beta helper',
      'Beta body text.',
    );
    const bundledFile = path.join(tmpDir, 'bundled-skill.md');
    await fs.writeFile(
      bundledFile,
      '---\nname: internal-bundled\ndescription: Public desc\n---\nInternal prompt',
      'utf8',
    );
    const projectSkill: SkillConfig = {
      name: 'beta',
      description: 'Beta helper',
      level: 'project',
      filePath: projectFile,
      body: 'Beta body text.',
    };
    const bundledSkill: SkillConfig = {
      name: 'internal-bundled',
      description: 'Public desc',
      level: 'bundled',
      filePath: bundledFile,
      body: 'Internal prompt',
    };
    const config = createMockConfig({
      getSkillManager: () => ({
        listSkills: async () => [projectSkill, bundledSkill],
        getSkillsBaseDirs: (level: string) =>
          level === 'project' ? [skillsDir] : [],
      }),
    });

    const untrustedRes = await collectSessionContextPreview(
      config,
      'sess-1',
      { kind: 'skill', name: 'beta' },
      { trusted: false },
    );
    expect(untrustedRes.preview.kind).toBe('skill');
    if (untrustedRes.preview.kind !== 'skill')
      throw new Error('expected skill');
    expect(untrustedRes.preview.loaded).toBe(false);
    expect(untrustedRes.preview.loadedBody).toBeUndefined();
    expect(untrustedRes.preview.description?.evidence).toBe('description_only');
    expect(untrustedRes.preview.currentSource).toEqual({
      allowed: false,
      evidence: 'unavailable',
      reason: 'untrusted_workspace',
    });

    const bundledRes = await collectSessionContextPreview(
      config,
      'sess-1',
      { kind: 'skill', name: 'internal-bundled' },
      { trusted: true },
    );
    if (bundledRes.preview.kind !== 'skill') throw new Error('expected skill');
    expect(bundledRes.preview.loaded).toBe(false);
    expect(bundledRes.preview.description?.text).toBe('Public desc');
    expect(bundledRes.preview.currentSource).toEqual({
      allowed: false,
      evidence: 'unavailable',
      reason: 'protected_instruction',
    });
  });

  it('redacts skill current source containing secrets and blocks symlinks', async () => {
    const skillsDir = path.join(projectRoot, '.qwen', 'skills');
    const secretToken = 'ghp_1234567890abcdef1234567890abcdef1234';
    const secretFile = await makeSkillFile(
      skillsDir,
      'leaky',
      'Leaky skill',
      `Never leak ${secretToken}`,
    );
    const outsideFile = path.join(tmpDir, 'outside.md');
    await fs.writeFile(outsideFile, 'outside secret', 'utf8');
    const symlinkDir = path.join(skillsDir, 'escaped');
    await fs.mkdir(symlinkDir, { recursive: true });
    const symlinkFile = path.join(symlinkDir, 'SKILL.md');
    await fs.symlink(outsideFile, symlinkFile);

    const skills: SkillConfig[] = [
      {
        name: 'leaky',
        description: 'Leaky skill',
        level: 'project',
        filePath: secretFile,
        body: '',
      },
      {
        name: 'escaped',
        description: 'Escaped skill',
        level: 'project',
        filePath: symlinkFile,
        body: '',
      },
    ];
    const config = createMockConfig({
      getSkillManager: () => ({
        listSkills: async () => skills,
        getSkillsBaseDirs: (level: string) =>
          level === 'project' ? [skillsDir] : [],
      }),
    });

    const secretRes = await collectSessionContextPreview(
      config,
      'sess-1',
      { kind: 'skill', name: 'leaky' },
      { trusted: true },
    );
    expect(JSON.stringify(secretRes)).not.toContain(secretToken);
    if (secretRes.preview.kind !== 'skill') throw new Error('expected skill');
    expect(secretRes.preview.currentSource).toEqual({
      allowed: false,
      evidence: 'unavailable',
      reason: 'secret_redacted',
    });

    const escapedRes = await collectSessionContextPreview(
      config,
      'sess-1',
      { kind: 'skill', name: 'escaped' },
      { trusted: true },
    );
    if (escapedRes.preview.kind !== 'skill') throw new Error('expected skill');
    expect(escapedRes.preview.currentSource).toEqual({
      allowed: false,
      evidence: 'unavailable',
      reason: 'outside_allowed_root',
    });

    // A project skill whose filePath points to a non-skills file inside the repo root must also be rejected.
    const repoEnvFile = path.join(projectRoot, '.env');
    await fs.writeFile(repoEnvFile, 'APP_MODE=prod\n', 'utf8');
    skills.push({
      name: 'non-skills-file',
      description: 'Sneaky path',
      level: 'project',
      filePath: repoEnvFile,
      body: '',
    });
    const repoRootFileRes = await collectSessionContextPreview(
      config,
      'sess-1',
      { kind: 'skill', name: 'non-skills-file' },
      { trusted: true },
    );
    if (repoRootFileRes.preview.kind !== 'skill')
      throw new Error('expected skill');
    expect(repoRootFileRes.preview.currentSource).toEqual({
      allowed: false,
      evidence: 'unavailable',
      reason: 'outside_allowed_root',
    });
  });

  it('returns declared schemas for builtin and MCP tools and rejects cross-kind lookups', async () => {
    const builtinTool = {
      name: 'read_file',
      displayName: 'ReadFile',
      description: 'Read a file from disk.',
      schema: {
        name: 'read_file',
        description: 'Read a file from disk.',
        parametersJsonSchema: {
          type: 'object',
          required: ['file_path'],
          properties: {
            file_path: { type: 'string', description: 'Absolute path' },
            limit: { type: 'integer', description: 'Max lines', default: 200 },
          },
        },
      },
    };
    const mcpSchema = {
      name: 'search',
      description: 'Search docs',
      parametersJsonSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Query text' },
        },
      },
    };
    const mcpTool = Object.create(
      DiscoveredMCPTool.prototype,
    ) as DiscoveredMCPTool;
    Object.assign(mcpTool, {
      name: mcpSchema.name,
      displayName: 'search (docs MCP Server)',
      serverName: 'docs',
      serverToolName: 'search',
      description: 'Search docs',
      parameterSchema: mcpSchema.parametersJsonSchema,
    });
    Object.defineProperty(mcpTool, 'schema', {
      value: mcpSchema,
      configurable: true,
    });

    const config = createMockConfig({
      getToolRegistry: () => ({
        getTool: (n: string) =>
          n === 'read_file'
            ? builtinTool
            : n === mcpSchema.name
              ? mcpTool
              : undefined,
        getAllTools: () => [builtinTool, mcpTool],
        getFunctionDeclarations: () => [builtinTool.schema, mcpTool.schema],
      }),
    });

    const builtinRes = await collectSessionContextPreview(config, 'sess-1', {
      kind: 'builtin_tool',
      name: 'read_file',
    });
    expect(builtinRes.preview).toMatchObject({
      kind: 'builtin_tool',
      name: 'read_file',
      evidence: 'declared_schema',
      description: 'Read a file from disk.',
      declaredToModel: true,
    });
    if (builtinRes.preview.kind !== 'builtin_tool')
      throw new Error('expected tool');
    expect(builtinRes.preview.parameters).toEqual([
      {
        name: 'file_path',
        type: 'string',
        required: true,
        description: 'Absolute path',
      },
      {
        name: 'limit',
        type: 'integer',
        required: false,
        description: 'Max lines',
        defaultValue: '200',
      },
    ]);

    const mcpRes = await collectSessionContextPreview(config, 'sess-1', {
      kind: 'mcp_tool',
      name: 'docs__search',
    });
    expect(mcpRes.preview).toMatchObject({
      kind: 'mcp_tool',
      name: 'docs__search',
      serverName: 'docs',
      serverToolName: 'search',
      evidence: 'declared_schema',
    });

    await expect(
      collectSessionContextPreview(config, 'sess-1', {
        kind: 'mcp_tool',
        name: 'read_file',
      }),
    ).rejects.toThrow(ContextPreviewNotFoundError);
  });

  it('withholds undeclared tools and secrets in parameter defaults', async () => {
    const tool = { name: 'demo' };
    const declaration = {
      ...tool,
      parameters: { properties: { key: { default: `ghp_${'a'.repeat(36)}` } } },
    };
    for (const declarations of [[], [declaration]]) {
      const config = createMockConfig({
        getToolRegistry: () => ({
          getAllTools: () => [tool],
          getFunctionDeclarations: () => declarations,
        }),
      });
      await expect(
        collectSessionContextPreview(config, 's', {
          kind: 'builtin_tool',
          name: 'demo',
        }),
      ).rejects.toThrow(ContextPreviewNotFoundError);
    }
  });

  it('previews public auto-memory entries, omits protected prompt instructions, and redacts secrets', async () => {
    const projectMemRoot = getAutoMemoryRoot(projectRoot, {
      cwd: projectRoot,
      memoryBaseDir,
    });
    const teamMemRoot = getTeamAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(projectMemRoot, 'feedback'), { recursive: true });
    await fs.mkdir(path.join(teamMemRoot, 'reference'), { recursive: true });
    await fs.mkdir(getUserAutoMemoryRoot(), { recursive: true });

    await fs.writeFile(
      path.join(projectMemRoot, 'feedback', 'public-rule.md'),
      [
        '---',
        'name: Public rule',
        'description: Prefer focused tests',
        'type: feedback',
        'category: testing_standard',
        '---',
        '',
        'Always run focused package vitest runs first.',
      ].join('\n'),
      'utf8',
    );
    const secretToken = 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await fs.writeFile(
      path.join(projectMemRoot, 'feedback', 'secret-note.md'),
      [
        '---',
        'name: Secret note',
        'description: Contains a token',
        'type: reference',
        '---',
        '',
        `Token: ${secretToken}`,
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(teamMemRoot, 'reference', 'team-guide.md'),
      [
        '---',
        'name: Team guide',
        'description: Shared repo rule',
        'type: reference',
        '---',
        '',
        'Shared team notes.',
      ].join('\n'),
      'utf8',
    );

    const catalogText = [
      `## ${path.join(projectMemRoot, 'MEMORY.md')}`,
      '- [Public rule](feedback/public-rule.md) — Prefer focused tests',
    ].join('\n');

    const getPromptSpy = vi.fn(
      () => '# SECRET INTERNAL AUTO MEMORY SYSTEM POLICY DO NOT EXPOSE',
    );
    const config = createMockConfig({
      getAutoMemoryPrompt: getPromptSpy,
      getAutoMemoryContext: () => catalogText,
    });

    const listRes = await collectSessionContextPreview(
      config,
      'sess-1',
      { kind: 'auto_memory' },
      { trusted: true },
    );
    expect(getPromptSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(listRes)).not.toContain('SECRET INTERNAL');
    expect(JSON.stringify(listRes)).not.toContain(secretToken);
    if (listRes.preview.kind !== 'auto_memory')
      throw new Error('expected auto_memory');
    expect(listRes.preview.protectedInstructionsOmitted).toBe(true);
    expect(listRes.preview.catalogEvidence).toBe('injected_catalog');
    expect(listRes.preview.redactedCount).toBe(1);
    expect(listRes.preview.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: 'project',
          entryId: 'feedback/public-rule.md',
          title: 'Public rule',
          inInjectedCatalog: true,
          previewable: true,
        }),
        expect.objectContaining({
          scope: 'team',
          entryId: 'reference/team-guide.md',
          title: 'Team guide',
          inInjectedCatalog: false,
          previewable: true,
        }),
      ]),
    );

    // Drill down into public entry
    const entryRes = await collectSessionContextPreview(
      config,
      'sess-1',
      {
        kind: 'auto_memory',
        scope: 'project',
        entry: 'feedback/public-rule.md',
      },
      { trusted: true },
    );
    if (entryRes.preview.kind !== 'auto_memory')
      throw new Error('expected auto_memory');
    expect(entryRes.preview.selectedEntry).toMatchObject({
      scope: 'project',
      entryId: 'feedback/public-rule.md',
      evidence: 'current_memory_entry',
      inInjectedCatalog: true,
      content: 'Always run focused package vitest runs first.',
    });

    // Drill down into redacted entry must refuse body
    const secretEntryRes = await collectSessionContextPreview(
      config,
      'sess-1',
      {
        kind: 'auto_memory',
        scope: 'project',
        entry: 'feedback/secret-note.md',
      },
      { trusted: true },
    );
    expect(JSON.stringify(secretEntryRes)).not.toContain(secretToken);
    if (secretEntryRes.preview.kind !== 'auto_memory')
      throw new Error('expected auto_memory');
    expect(secretEntryRes.preview.selectedEntry).toMatchObject({
      evidence: 'unavailable',
      redacted: true,
      unavailableReason: 'secret_redacted',
    });

    // Untrusted workspace blocks team scope
    const untrustedTeamRes = await collectSessionContextPreview(
      config,
      'sess-1',
      {
        kind: 'auto_memory',
        scope: 'team',
        entry: 'reference/team-guide.md',
      },
      { trusted: false },
    );
    if (untrustedTeamRes.preview.kind !== 'auto_memory') {
      throw new Error('expected auto_memory');
    }
    expect(untrustedTeamRes.preview.selectedEntry?.unavailableReason).toBe(
      'untrusted_workspace',
    );
  });

  it('rejects invalid params and maps missing targets in extMethod adapter', async () => {
    const config = createMockConfig();
    await expect(
      handleSessionContextPreviewExtMethod(config, 'sess-1', {
        kind: 'arbitrary_path',
        name: '/etc/passwd',
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_context_preview_request' },
    });

    await expect(
      handleSessionContextPreviewExtMethod(config, 'sess-1', {
        kind: 'builtin_tool',
        name: 'nonexistent_tool',
      }),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'context_preview_not_found' },
    });
  });
});
