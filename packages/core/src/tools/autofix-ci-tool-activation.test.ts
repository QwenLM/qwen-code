/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config, deriveConfig } from '../config/config.js';
import { shouldAutoEnableAutofixCiTool } from './autofix-ci-tool-activation.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { SkillConfig } from '../skills/types.js';
import { applySkillSideEffects } from './skill-utils.js';
import { ToolNames } from './tool-names.js';
const skill = (over: Partial<SkillConfig> = {}): SkillConfig =>
  ({
    name: 'autofix-ci',
    description: 'CI guard',
    level: 'bundled',
    filePath: '/bundled/autofix-ci/SKILL.md',
    body: 'guard CI',
    ...over,
  }) as SkillConfig;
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
  it('recognizes /autofix-ci prompts, activates/rotates cleanly, and guards skill side effects', async () => {
    expect([
      shouldAutoEnableAutofixCiTool('/autofix-ci --once'),
      shouldAutoEnableAutofixCiTool('Run /autofix-ci tick --branch main'),
      shouldAutoEnableAutofixCiTool('fix the autofix-ci bug'),
      shouldAutoEnableAutofixCiTool('/autofix-pr 42'),
    ]).toEqual([true, true, false, false]);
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
        .some((e) => e.name === ToolNames.AUTOFIX_CI),
    ).toBe(true);
    expect(JSON.stringify(setTools.mock.lastCall?.[0])).toBe(before);
    const calls = setTools.mock.calls.length;
    await config.enableAutofixCiTool('/autofix-ci tick');
    expect(setTools).toHaveBeenCalledTimes(calls);
    const tool = registry.getTool(ToolNames.AUTOFIX_CI) as unknown as {
      shouldDefer: boolean;
      isOutputMarkdown: boolean;
    };
    expect([tool.shouldDefer, tool.isOutputMarkdown]).toEqual([true, false]);
    config.startNewSession('next-session');
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_CI);
    expect(config.isAutofixCiSessionActive()).toBe(false);
    await applySkillSideEffects(
      config,
      skill({
        level: 'project',
        filePath: '/untrusted/project/autofix-ci/SKILL.md',
        body: 'do things',
      }),
    );
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_CI);
    expect(config.isAutofixCiSessionActive()).toBe(false);
    await applySkillSideEffects(config, skill());
    expect(registry.getAllToolNames()).toContain(ToolNames.AUTOFIX_CI);
    expect(config.isAutofixCiSessionActive()).toBe(true);
    const off = { isAutofixCiSessionActive: () => false } as unknown as Config;
    expect(config.getSkillManager()!.isSkillActive(skill(), config)).toBe(true);
    expect(config.getSkillManager()!.isSkillActive(skill(), off)).toBe(false);
    const legacy = {} as unknown as Config;
    expect(config.getSkillManager()!.isSkillActive(skill(), legacy)).toBe(
      false,
    );
    const failingConfig = {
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
    await expect(applySkillSideEffects(failingConfig, skill())).rejects.toThrow(
      /boom/,
    );
  });
  it('refuses autofix helpers on derived config', async () => {
    const child = deriveConfig((await setupSession()).config);
    await child.enableAutofixPrTool();
    await child.enableAutofixCiTool('/autofix-ci --once');
    const names = child.getToolRegistry()?.getAllToolNames() ?? [];
    expect(child.isAutofixCiSessionActive()).toBe(false);
    expect(names).not.toContain(ToolNames.AUTOFIX_CI);
    expect(names).not.toContain(ToolNames.AUTOFIX_PR);
  });
});
