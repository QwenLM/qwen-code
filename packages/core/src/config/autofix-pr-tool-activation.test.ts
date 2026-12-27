/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { Config, shouldAutoEnableAutofixPrTool } from './config.js';
import { SendMessageType } from '../core/client.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { SkillConfig } from '../skills/types.js';
import { applySkillSideEffects } from '../tools/skill-utils.js';
import { ToolNames } from '../tools/tool-names.js';

describe('autofix_pr on-demand tool activation', () => {
  let directory: string;
  const activeConfigs: Config[] = [];

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-activation-'));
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

  async function setupSession(
    options: {
      codeModeOnly?: boolean;
      coreTools?: string[];
    } = {},
  ) {
    const config = new Config({
      cwd: directory,
      targetDir: directory,
      model: 'test-model',
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      telemetry: { enabled: false },
      overrideExtensions: ['none'],
      codeModeOnly: options.codeModeOnly,
      coreTools: options.coreTools,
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

  it('keeps autofix_pr out of default sessions, activates it via bundled autofix-pr skill without breaking prompt cache, and unregisters on session reset', async () => {
    const { config, registry, client, setTools } = await setupSession();

    await client.setTools();
    const before = JSON.stringify(setTools.mock.lastCall?.[0]);
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);
    expect(
      registry
        .getDeferredToolSummary()
        .some((entry) => entry.name === ToolNames.AUTOFIX_PR),
    ).toBe(false);

    const beforeSearch = await registry
      .getTool(ToolNames.TOOL_SEARCH)!
      .build({ query: 'select:autofix_pr' })
      .execute(new AbortController().signal);
    expect(String(beforeSearch.llmContent)).not.toContain('<function>');

    await applySkillSideEffects(config, {
      name: 'autofix-pr',
      description: 'Autofix PR',
      level: 'bundled',
      filePath: '/bundled/autofix-pr/SKILL.md',
      body: 'Watch and fix the PR.',
    } as SkillConfig);
    expect(setTools).toHaveBeenCalledTimes(2);
    expect(registry.getAllToolNames()).toContain(ToolNames.AUTOFIX_PR);
    expect(
      registry
        .getDeferredToolSummary()
        .some((entry) => entry.name === ToolNames.AUTOFIX_PR),
    ).toBe(true);
    // Direct-mode declarations remain byte-identical because autofix_pr is deferred.
    expect(JSON.stringify(setTools.mock.lastCall?.[0])).toBe(before);

    const afterSearch = await registry
      .getTool(ToolNames.TOOL_SEARCH)!
      .build({ query: 'select:autofix_pr' })
      .execute(new AbortController().signal);
    expect(afterSearch.error).toBeUndefined();
    const declaration = String(afterSearch.llmContent).match(
      /<function>(.*?)<\/function>/s,
    )?.[1];
    expect(declaration).toBeDefined();
    expect(JSON.parse(declaration!)).toEqual(
      registry.getTool(ToolNames.AUTOFIX_PR)!.schema,
    );

    config.startNewSession('next-session');
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);
    expect(registry.getTool(ToolNames.AUTOFIX_PR)).toBeUndefined();
    expect(
      registry
        .getDeferredToolSummary()
        .some((entry) => entry.name === ToolNames.AUTOFIX_PR),
    ).toBe(false);
    const afterResetSearch = await registry
      .getTool(ToolNames.TOOL_SEARCH)!
      .build({ query: 'select:autofix_pr' })
      .execute(new AbortController().signal);
    expect(String(afterResetSearch.llmContent)).not.toContain('<function>');
  });

  it('exposes direct-only autofix_pr in CodeModeOnly only after activation', async () => {
    const { config, registry, client, setTools } = await setupSession({
      codeModeOnly: true,
    });

    await client.setTools();
    const declaredNames = () =>
      (
        (
          setTools.mock.lastCall?.[0] as Array<{
            functionDeclarations?: Array<{ name?: string }>;
          }>
        )?.[0]?.functionDeclarations ?? []
      ).map((d) => d.name);
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);
    expect(declaredNames()).not.toContain(ToolNames.AUTOFIX_PR);

    await config.enableAutofixPrTool();
    expect(declaredNames()).toContain(ToolNames.AUTOFIX_PR);

    config.startNewSession('next-code-mode-session');
    await client.setTools();
    expect(declaredNames()).not.toContain(ToolNames.AUTOFIX_PR);
  });

  it('respects coreTools allowlist when enabling autofix_pr', async () => {
    const { config, registry, client, setTools } = await setupSession({
      coreTools: [ToolNames.READ_FILE],
    });

    await client.setTools();
    setTools.mockClear();
    await config.enableAutofixPrTool();
    expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);
    expect(setTools).not.toHaveBeenCalled();
  });

  describe('prompt-triggered auto-activation', () => {
    it.each([
      '/autofix-pr',
      '/autofix-pr 123',
      'Run /autofix-pr tick o/r#7 --task abc123',
      'Run /autofix-pr after-fix o/r#7 --task abc123 --attempt a1',
      'Written by Qwen Code: background fix of /autofix-pr for o/r#7.',
      'Please execute `/autofix-pr status` now.',
    ])('detects /autofix-pr trigger in prompt: %s', (prompt) => {
      expect(shouldAutoEnableAutofixPrTool(prompt)).toBe(true);
    });

    it.each([
      'hello world',
      'Inspect packages/cli/src/commands/autofix-pr/schedule.ts',
      'Update .qwen/tmp/autofix-pr-123-plan.json',
      'Read packages/core/src/skills/bundled/autofix-pr/SKILL.md',
    ])(
      'does not false-trigger on ordinary prompts or file paths: %s',
      (prompt) => {
        expect(shouldAutoEnableAutofixPrTool(prompt)).toBe(false);
      },
    );

    it('idempotently enables autofix_pr for cron/user prompts without re-refreshing tools', async () => {
      const { config, registry, client, setTools } = await setupSession();
      await client.setTools();
      setTools.mockClear();

      expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);

      await config.enableAutofixPrToolForPrompt(
        'Run /autofix-pr tick o/r#7 --task abc123',
      );
      expect(registry.getAllToolNames()).toContain(ToolNames.AUTOFIX_PR);
      expect(setTools).toHaveBeenCalledTimes(1);

      await config.enableAutofixPrToolForPrompt(
        'Run /autofix-pr after-fix o/r#7 --task abc123 --attempt a1',
      );
      expect(setTools).toHaveBeenCalledTimes(1);
    });

    it('preserves subagent and restricted-session safety gates on prompt auto-activation', async () => {
      const { config, registry } = await setupSession();

      await runWithAgentContext('autofix-child', () =>
        config.enableAutofixPrToolForPrompt(
          'Run /autofix-pr tick o/r#7 --task abc123',
        ),
      );
      expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);

      for (const restriction of [
        { bareMode: true },
        { provisionalWorkspace: true },
      ]) {
        const restricted = new Config({
          cwd: directory,
          targetDir: directory,
          model: 'test-model',
          debugMode: false,
          chatRecording: false,
          usageStatisticsEnabled: false,
          telemetry: { enabled: false },
          overrideExtensions: ['none'],
          ...restriction,
        });
        activeConfigs.push(restricted);
        await restricted.initialize();
        await restricted.enableAutofixPrToolForPrompt(
          'Run /autofix-pr tick o/r#7 --task abc123',
        );
        expect(restricted.getToolRegistry().getAllToolNames()).not.toContain(
          ToolNames.AUTOFIX_PR,
        );
      }

      const managed = new Config({
        cwd: directory,
        targetDir: directory,
        model: 'test-model',
        debugMode: false,
        chatRecording: false,
        usageStatisticsEnabled: false,
        telemetry: { enabled: false },
        overrideExtensions: ['none'],
        sessionExecutionEngine: 'managed',
      });
      const managedPermissions = vi.spyOn(managed, 'getPermissionManager');
      await managed.enableAutofixPrToolForPrompt(
        'Run /autofix-pr tick o/r#7 --task abc123',
      );
      expect(managedPermissions).not.toHaveBeenCalled();
    });

    it('auto-activates autofix_pr in LlmClient.sendMessageStream for Cron and UserQuery prompts but not ToolResult', async () => {
      const { config, registry, client } = await setupSession();
      const abort = new AbortController();
      abort.abort();

      // ToolResult containing /autofix-pr must not auto-register the tool.
      const toolResultStream = client.sendMessageStream(
        [{ text: 'Run /autofix-pr tick o/r#7 --task abc123' }],
        abort.signal,
        'p-tool-result',
        { type: SendMessageType.ToolResult },
      );
      await toolResultStream.next();
      expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);

      // Cron wakeup prompt registers autofix_pr before reaching the model.
      const cronStream = client.sendMessageStream(
        'Run /autofix-pr tick o/r#7 --task abc123',
        abort.signal,
        'p-cron',
        { type: SendMessageType.Cron },
      );
      await cronStream.next();
      expect(registry.getAllToolNames()).toContain(ToolNames.AUTOFIX_PR);

      // Reset session and verify UserQuery prompt also auto-activates it.
      config.startNewSession('restored-session');
      expect(registry.getAllToolNames()).not.toContain(ToolNames.AUTOFIX_PR);

      const userStream = client.sendMessageStream(
        '/autofix-pr 42',
        abort.signal,
        'p-user',
        { type: SendMessageType.UserQuery },
      );
      await userStream.next();
      expect(registry.getAllToolNames()).toContain(ToolNames.AUTOFIX_PR);
    });
  });
});
