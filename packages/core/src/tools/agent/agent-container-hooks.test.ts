/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { computeHookKey } from '../../hooks/hook-key.js';
import { SessionHooksManager } from '../../hooks/sessionHooksManager.js';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
} from '../../hooks/types.js';
import type { HookSystem } from '../../hooks/hookSystem.js';
import { AgentTool } from './agent.js';

function makeAgentTool(sessionHooks: SessionHooksManager) {
  const hookSystem = {
    getRegistry: () => ({ getAllHooks: () => [] }),
    getSessionHooksManager: () => sessionHooks,
  } as unknown as HookSystem;
  const config = {
    getSessionId: () => 'session-container-test',
    getDisableAllHooks: () => false,
    getHookSystem: () => hookSystem,
    getSubagentManager: () => ({
      listSubagents: vi.fn().mockResolvedValue([]),
      loadSubagent: vi.fn().mockResolvedValue(null),
      addChangeListener: vi.fn(() => () => {}),
      getAvailableModelGrades: () => new Map(),
    }),
    getApprovalMode: () => 'default',
    getTargetDir: () => '/tmp',
    getWorkingDir: () => '/tmp',
    getMessageBus: () => undefined,
    getLlmClient: () => undefined,
    isTodoWriteEnabled: () => false,
    isAgentTeamEnabled: () => false,
    getAgentExecutionBackend: () => 'container',
    getExecutionEnvironmentFactory: () => vi.fn(),
  } as unknown as Config;
  return new AgentTool(config);
}

describe('AgentTool container execution host-hook guard', () => {
  const containerParams = {
    description: 'Run isolated check',
    prompt: 'Inspect repo',
    subagent_type: 'general-purpose',
  };

  it('allows container execution when every session hook has enabled: false', () => {
    const manager = new SessionHooksManager();
    const disabledHook: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo off',
      enabled: false,
    };
    manager.addSessionHook(
      'session-container-test',
      HookEventName.PreToolUse,
      'Bash',
      disabledHook,
    );
    const tool = makeAgentTool(manager);
    expect(tool.validateToolParams(containerParams)).toBeNull();
  });

  it('allows container execution when every session hook is disabled by hooks.disabled', () => {
    const manager = new SessionHooksManager();
    const hook: CommandHookConfig = {
      type: HookType.Command,
      command: 'echo disabled-by-settings',
    };
    const key = computeHookKey(hook, HookEventName.PreToolUse, 'Bash');
    manager.setDisabledHookEntries(new Set([key]));
    manager.addSessionHook(
      'session-container-test',
      HookEventName.PreToolUse,
      'Bash',
      hook,
    );
    const tool = makeAgentTool(manager);
    expect(tool.validateToolParams(containerParams)).toBeNull();
  });

  it('still rejects container execution when an executable session hook is present', () => {
    const manager = new SessionHooksManager();
    manager.addSessionHook(
      'session-container-test',
      HookEventName.PreToolUse,
      'Bash',
      {
        type: HookType.Command,
        command: 'echo active',
      },
    );
    const tool = makeAgentTool(manager);
    expect(tool.validateToolParams(containerParams)).toContain(
      'enabled host hooks',
    );
  });
});
