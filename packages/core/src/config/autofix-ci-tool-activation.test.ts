/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from './config.js';
import { shouldAutoEnableAutofixCiTool } from './autofix-ci-tool-activation.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { SkillConfig } from '../skills/types.js';
import { applySkillSideEffects } from '../tools/skill-utils.js';
import { ToolNames } from '../tools/tool-names.js';

describe('autofix_ci on-demand tool activation', () => {
  let directory: string;
  const activeConfigs: Config[] = [];

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'autofix-ci-activation-'));
    vi.stubEnv('QWEN_HOME', directory);
  });

  afterEach(async () => {
    for (const config of activeConfigs.splice(0)) {
      await config.getToolRegistry()?.stop();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  async function setupSession() {
    const config = new Config({
      cwd: directory,
      targetDir: directory,
      model: 'test-model',
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      telemetry: { enabled: false },
      overrideExtensions: ['none'],
    });
    activeConfigs.push(config);
    await config.initialize();
    const registry = config.getToolRegistry();
    const setTools = vi.fn();
    const client = config.getLlmClient();
    vi.spyOn(client, 'isInitialized').mockReturnValue(true);
    vi.spyOn(client, 'getChat').mockReturnValue({
      setTools,
      getHistory: () => [],
      getHistoryShallow: () => [],
    } as unknown as LlmChat);
    return { config, registry, client, setTools };
  }

  it('recognizes /autofix-ci prompts including scheduled ticks', () => {
    expect(shouldAutoEnableAutofixCiTool('/autofix-ci --once')).toBe(true);
    expect(
      shouldAutoEnableAutofixCiTool('Run /autofix-ci tick --branch main'),
    ).toBe(true);
    expect(shouldAutoEnableAutofixCiTool('fix the autofix-ci bug')).toBe(false);
    expect(shouldAutoEnableAutofixCiTool('/autofix-pr 42')).toBe(false);
  });

  it('activates the deferred tool and session flag from a prompt, then clears on rotation', async () => {
    const { config, registry, client, setTools } = await setupSession();

    await client.setTools();
    const before = JSON.stringify(setTools.mock.lastCall?.[0]);
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_CI);
    expect(config.isAutofixCiSessionActive()).toBe(false);

    await config.enableAutofixCiTool('fix the autofix-ci bug');
    expect(config.isAutofixCiSessionActive()).toBe(false);
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_CI);

    await config.enableAutofixCiTool('/autofix-ci --once');

    expect(config.isAutofixCiSessionActive()).toBe(true);
    expect(registry.getAllToolNames()).toContain(ToolNames.AUTOFIX_CI);
    expect(
      registry
        .getDeferredToolSummary()
        .some((entry) => entry.name === ToolNames.AUTOFIX_CI),
    ).toBe(true);
    // Deferred tools do not change direct-mode declarations.
    expect(JSON.stringify(setTools.mock.lastCall?.[0])).toBe(before);

    const tool = registry.getTool(ToolNames.AUTOFIX_CI)!;
    expect((tool as unknown as { shouldDefer: boolean }).shouldDefer).toBe(
      true,
    );
    expect(
      (tool as unknown as { isOutputMarkdown: boolean }).isOutputMarkdown,
    ).toBe(false);

    config.startNewSession('next-session');
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_CI);
    expect(config.isAutofixCiSessionActive()).toBe(false);
  });

  it('activates through the bundled skill side effect but not a project skill of the same name', async () => {
    const { config, registry } = await setupSession();

    await applySkillSideEffects(config, {
      name: 'autofix-ci',
      description: 'CI guard',
      level: 'project',
      filePath: '/untrusted/project/autofix-ci/SKILL.md',
      body: 'do things',
    } as SkillConfig);
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_CI);
    expect(config.isAutofixCiSessionActive()).toBe(false);

    await applySkillSideEffects(config, {
      name: 'autofix-ci',
      description: 'CI guard',
      level: 'bundled',
      filePath: '/bundled/autofix-ci/SKILL.md',
      body: 'guard CI',
    } as SkillConfig);
    expect(registry.getAllToolNames()).toContain(ToolNames.AUTOFIX_CI);
    expect(config.isAutofixCiSessionActive()).toBe(true);
  });

  it('wraps activation failures in AutofixCiActivationError', async () => {
    const config = {
      getHookSystem: () => undefined,
      getSessionId: () => 's',
      getPermissionManager: () => undefined,
      isExplicitlyTrustedFolder: () => true,
      enableReviewWorkflow: vi.fn(),
      enableAutofixPrTool: vi.fn(),
      isWorkspaceAgentSession: () => false,
      enableAutofixCiTool: () => {
        throw new Error('boom');
      },
    } as unknown as Config;
    await expect(
      applySkillSideEffects(config, {
        name: 'autofix-ci',
        description: 'CI guard',
        level: 'bundled',
        filePath: '/bundled/autofix-ci/SKILL.md',
        body: 'guard CI',
      } as SkillConfig),
    ).rejects.toThrow(/boom/);
  });
});
