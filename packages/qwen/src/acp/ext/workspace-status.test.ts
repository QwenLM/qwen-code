/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ConfigSource,
  DiscoveredMCPTool,
  HookEventName,
  HookType,
  type Config,
  type LoadedPlugin,
  type SkillDefinition,
} from '@qwen-code/core';
import { describe, expect, it } from 'vitest';
import {
  handleWorkspaceExtensionsStatus,
  projectWorkspaceExtensionsStatus,
} from './workspace-extensions-status.js';
import {
  HOOK_PUBLIC_PROJECTION,
  handleWorkspaceHooksStatus,
  projectWorkspaceHooksStatus,
  serializeKernelHookConfig,
} from './workspace-hooks-status.js';
import {
  handleWorkspaceProvidersStatus,
  projectWorkspaceProvidersStatus,
} from './workspace-providers-status.js';
import {
  handleWorkspaceSkillsStatus,
  projectWorkspaceSkillsStatus,
} from './workspace-skills-status.js';
import { resolveWorkspaceConfig } from './workspace-status.js';
import {
  handleWorkspaceToolsStatus,
  projectWorkspaceToolsStatus,
} from './workspace-tools-status.js';

describe('resolveWorkspaceConfig', () => {
  it('prefers a live session whose target dir matches params.cwd', () => {
    const configA = { getTargetDir: () => '/work-a' } as unknown as Config;
    const configB = { getTargetDir: () => '/work-b' } as unknown as Config;
    const resolved = resolveWorkspaceConfig(
      { cwd: '/work-b' },
      {
        getActiveSessionIds: () => ['s1', 's2'],
        getSessionConfig: (id) => (id === 's1' ? configA : configB),
      },
    );
    expect(resolved).toEqual({ workspaceCwd: '/work-b', config: configB });
  });

  it('skips sessions whose config throws and falls back cleanly when none exist', () => {
    const resolved = resolveWorkspaceConfig(
      { cwd: '/idle-work' },
      {
        getActiveSessionIds: () => ['opening'],
        getSessionConfig: () => {
          throw new Error('still starting');
        },
      },
    );
    expect(resolved).toEqual({
      workspaceCwd: '/idle-work',
      config: undefined,
    });
  });
});

describe('workspace skills status', () => {
  it('returns initialized: false when no session is live', () => {
    expect(
      handleWorkspaceSkillsStatus(
        { cwd: '/work' },
        { resolve: () => ({ workspaceCwd: '/work' }) },
      ),
    ).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: false,
      skills: [],
    });
  });

  it('projects skills with levels, disabled state, and load errors', () => {
    const skills: SkillDefinition[] = [
      {
        name: 'review',
        description: 'Review PRs',
        location: '/work/.qwen/skills/review/SKILL.md',
        skillRoot: '/work/.qwen/skills/review',
        body: '',
        source: 'project',
        argumentHint: '<pr>',
      },
      {
        name: 'ext:deploy',
        description: 'Deploy app',
        location: '/ext/deploy/SKILL.md',
        skillRoot: '/ext/deploy',
        body: '',
        source: 'plugin',
        pluginName: 'deploy-ext',
        disabled: true,
        userInvocable: false,
      },
      {
        name: 'hidden-managed',
        description: 'Internal',
        location: '/internal',
        skillRoot: '/internal',
        body: '',
        source: 'built-in',
        managed: {
          id: 'm1',
          sourceId: 'org',
          userVisible: false,
          userCanDisable: false,
          disabled: false,
        },
      },
    ];

    const result = projectWorkspaceSkillsStatus('/work', {
      getAllSkills: () => skills,
      getSkillState: (skill) => {
        const name = typeof skill === 'string' ? skill : skill.name;
        return name === 'ext:deploy' ? { state: 'off' } : { state: 'on' };
      },
      getLoadErrors: () => [
        {
          configType: 'skill',
          filePath: '/work/bad/SKILL.md',
          message: 'Bad frontmatter',
          severity: 'warning',
        },
      ],
    });

    expect(result).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: true,
      skills: [
        {
          kind: 'skill',
          status: 'disabled',
          name: 'ext:deploy',
          description: 'Deploy app',
          level: 'extension',
          modelInvocable: false,
          disabledReason: 'hard',
          userInvocable: false,
          installedPath: '/ext/deploy/SKILL.md',
          extensionName: 'deploy-ext',
        },
        {
          kind: 'skill',
          status: 'ok',
          name: 'review',
          description: 'Review PRs',
          level: 'project',
          modelInvocable: true,
          installedPath: '/work/.qwen/skills/review/SKILL.md',
          argumentHint: '<pr>',
        },
      ],
      errors: [
        {
          kind: 'skills',
          status: 'warning',
          error: 'Bad frontmatter',
        },
      ],
    });
  });
});

describe('workspace tools status', () => {
  it('excludes MCP tools, reflects excluded tools, and sorts by name', () => {
    const mcpTool = Object.create(
      DiscoveredMCPTool.prototype,
    ) as DiscoveredMCPTool;
    Object.assign(mcpTool, {
      name: 'mcp__srv__tool',
      serverName: 'srv',
      displayName: 'MCP Tool',
      description: 'from mcp',
    });

    const result = projectWorkspaceToolsStatus(
      '/work',
      [
        { name: 'Write', displayName: 'Write File', description: 'Writes' },
        mcpTool,
        {
          name: 'Bash',
          displayName: 'Shell',
          description: 'Runs shell',
          configurationName: 'ShellTool',
        },
        { name: 'Workflow', displayName: 'Workflow', description: 'Runs wf' },
      ],
      new Set(['ShellTool', 'RunWorkflow']),
    );

    expect(result).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: true,
      acpChannelLive: true,
      tools: [
        {
          name: 'Bash',
          displayName: 'Shell',
          description: 'Runs shell',
          enabled: false,
        },
        {
          name: 'Workflow',
          displayName: 'Workflow',
          description: 'Runs wf',
          enabled: false,
        },
        {
          name: 'Write',
          displayName: 'Write File',
          description: 'Writes',
          enabled: true,
        },
      ],
    });
  });

  it('returns an empty initialized envelope when no session is live', () => {
    expect(
      handleWorkspaceToolsStatus(
        { cwd: '/work' },
        { resolve: () => ({ workspaceCwd: '/work' }) },
      ),
    ).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: true,
      acpChannelLive: true,
      tools: [],
    });
  });
});

describe('workspace providers status', () => {
  it('returns initialized: false when no session is live', async () => {
    expect(
      await handleWorkspaceProvidersStatus(
        { cwd: '/work' },
        { resolve: () => ({ workspaceCwd: '/work', hasSession: false }) },
      ),
    ).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: false,
      providers: [],
    });
  });

  it('groups models by provider protocol, marks current model, and strips URL secrets', () => {
    const status = projectWorkspaceProvidersStatus('/work', {
      currentModelKey: 'openai/gpt-4o',
      customProviders: [
        {
          providerId: 'openai',
          protocol: 'openai',
          baseUrl: 'https://user:secret@api.example.com/v1',
        },
      ],
      models: [
        {
          source: 'openai',
          key: 'openai/gpt-4o',
          displayName: 'GPT-4o',
          capabilities: {
            vision: true,
            reasoning: {
              supported: true,
              supportedEfforts: ['low', 'high'],
            },
          },
          limits: { maxContextTokens: 128000 },
        },
        {
          source: 'openai',
          key: 'openai/disabled-model',
          displayName: 'Hidden',
          enabled: false,
          capabilities: {
            vision: false,
            reasoning: { supported: false, supportedEfforts: [] },
          },
          limits: { maxContextTokens: 8192 },
        },
      ],
    });

    expect(status).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: true,
      current: {
        authType: 'openai',
        modelId: 'openai/gpt-4o',
        baseUrl: 'https://api.example.com/v1',
      },
      providers: [
        {
          kind: 'model_provider',
          status: 'ok',
          authType: 'openai',
          current: true,
          models: [
            {
              modelId: 'openai/gpt-4o',
              baseModelId: 'gpt-4o',
              name: 'GPT-4o',
              contextLimit: 128000,
              modalities: { image: true },
              baseUrl: 'https://api.example.com/v1',
              isCurrent: true,
              isRuntime: false,
              configOptions: [
                {
                  id: 'reasoning_effort',
                  name: 'Reasoning effort',
                  type: 'select',
                  options: [
                    { value: 'low', name: 'low' },
                    { value: 'high', name: 'high' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  });
});

describe('workspace hooks status', () => {
  it('omits secrets and internal runtime hooks and marks redacted-v1 projection', () => {
    const commandConfig = serializeKernelHookConfig({
      type: HookType.Command,
      command: 'echo hi',
      env: { PATH: '/custom/bin', SECRET: 'must-not-leak' },
      timeout: 30,
      shell: 'bash',
      requiresCheckout: false,
    });
    expect(
      serializeKernelHookConfig({
        type: HookType.Command,
        command: 'echo ok',
        env: null as unknown as Record<string, string>,
      }),
    ).toEqual({ type: 'command', command: 'echo ok' });
    expect(commandConfig).toEqual({
      type: 'command',
      command: 'echo hi',
      hasCustomPath: true,
      timeout: 30,
      shell: 'bash',
      requiresCheckout: false,
    });
    expect(commandConfig).not.toHaveProperty('env');

    const httpConfig = serializeKernelHookConfig({
      type: HookType.Http,
      url: 'https://hooks.example.com/run',
      headers: { Authorization: 'Bearer secret' },
      allowedEnvVars: ['FOO'],
    });
    expect(httpConfig).toEqual({
      type: 'http',
      url: 'https://hooks.example.com/run',
      allowedEnvVars: ['FOO'],
    });
    expect(httpConfig).not.toHaveProperty('headers');

    const status = projectWorkspaceHooksStatus(
      '/work',
      [
        {
          eventName: HookEventName.PreToolUse,
          source: ConfigSource.Project,
          matcher: 'Bash',
          enabled: true,
          config: { type: HookType.Command, command: 'lint.sh' },
        },
        {
          eventName: HookEventName.PostToolUse,
          source: ConfigSource.Runtime,
          enabled: true,
          config: {
            type: HookType.Runtime,
            name: 'internal-guard',
            action: async () => undefined,
          },
        },
        {
          eventName: HookEventName.Stop,
          source: ConfigSource.Plugins,
          enabled: true,
          config: { type: HookType.Prompt, prompt: 'check done' },
        },
      ],
      false,
    );

    expect(status.initialized).toBe(true);
    expect(status.disabled).toBe(false);
    expect(status.events['PreToolUse']).toBeDefined();
    expect(status.hooks).toEqual([
      {
        kind: 'hook',
        eventName: 'PreToolUse',
        config: { type: 'command', command: 'lint.sh' },
        source: 'project',
        publicProjection: HOOK_PUBLIC_PROJECTION,
        matcher: 'Bash',
        enabled: true,
      },
      {
        kind: 'hook',
        eventName: 'Stop',
        config: { type: 'prompt', prompt: 'check done' },
        source: 'extensions',
        publicProjection: HOOK_PUBLIC_PROJECTION,
        enabled: true,
      },
    ]);
  });

  it('returns initialized: false when no session is live', () => {
    expect(
      handleWorkspaceHooksStatus(
        { cwd: '/work' },
        { resolve: () => ({ workspaceCwd: '/work', hasSession: false }) },
      ),
    ).toMatchObject({
      v: 1,
      workspaceCwd: '/work',
      initialized: false,
      disabled: false,
      hooks: [],
    });
  });
});

describe('workspace extensions status', () => {
  it('projects non-builtin kernel plugins to extension entries', () => {
    const plugins: LoadedPlugin[] = [
      {
        name: 'builtin-helper',
        manifest: { name: 'builtin-helper', version: '1.0.0' },
        path: '/builtin',
        source: 'builtin',
        repository: 'builtin',
        isBuiltin: true,
        enabled: true,
      },
      {
        name: 'my-plugin',
        displayName: 'My Plugin',
        manifest: {
          name: 'my-plugin',
          version: '2.1.0',
          description: 'Adds tools',
        },
        path: '/plugins/my-plugin',
        source: 'community',
        repository: 'https://user:token@github.com/org/my-plugin',
        enabled: true,
        sha: 'abc123',
        skillsPath: '/plugins/my-plugin/skills',
        agentsPath: '/plugins/my-plugin/agents',
        rulesPath: '/plugins/my-plugin/rules',
        commandsMetadata: {
          hello: { name: 'hello', description: 'Say hi' } as never,
        },
        mcpServers: {
          srv1: {} as never,
        },
        hooksConfig: {
          [HookEventName.PreToolUse]: [
            { hooks: [{ type: HookType.Command, command: 'echo 1' }] },
          ],
        },
        settings: { theme: 'dark' },
      },
    ];

    expect(
      projectWorkspaceExtensionsStatus('/work', plugins, [
        {
          name: 'my-plugin:skill-one',
          pluginId: 'my-plugin@community',
          pluginName: 'my-plugin',
        },
        {
          name: 'my-plugin:skill-two',
          pluginId: 'my-plugin@community',
          pluginName: 'my-plugin',
        },
      ]),
    ).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: true,
      extensions: [
        {
          kind: 'extension',
          id: 'my-plugin@community',
          name: 'my-plugin',
          displayName: 'My Plugin',
          description: 'Adds tools',
          version: '2.1.0',
          isActive: true,
          path: '/plugins/my-plugin',
          source: 'https://github.com/org/my-plugin',
          installType: 'git',
          ref: 'abc123',
          updateState: 'unknown',
          capabilities: {
            mcpServerCount: 1,
            skillCount: 2,
            agentCount: 1,
            hookCount: 1,
            commandCount: 1,
            contextFileCount: 1,
            channelCount: 0,
            hasSettings: true,
          },
          details: {
            mcpServers: ['srv1'],
            commands: ['hello'],
            skills: ['my-plugin:skill-one', 'my-plugin:skill-two'],
            agents: ['/plugins/my-plugin/agents'],
            contextFiles: ['/plugins/my-plugin/rules'],
            settings: ['theme'],
          },
        },
      ],
    });
  });

  it('returns initialized: false when no session is live', () => {
    expect(
      handleWorkspaceExtensionsStatus(
        { cwd: '/work' },
        { resolve: () => ({ workspaceCwd: '/work', hasSession: false }) },
      ),
    ).toEqual({
      v: 1,
      workspaceCwd: '/work',
      initialized: false,
      extensions: [],
    });
  });
});
