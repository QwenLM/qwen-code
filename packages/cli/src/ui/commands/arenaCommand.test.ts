/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import type { ArenaManager } from '@qwen-code/qwen-code-core';
import { ArenaSessionStatus } from '@qwen-code/qwen-code-core/agents/arena/types.js';
import { AgentStatus } from '@qwen-code/qwen-code-core/agents/runtime/agent-types.js';
import { arenaCommand } from './arenaCommand.js';
import type {
  CommandContext,
  OpenDialogActionReturn,
  SlashCommand,
} from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { setLanguageAsync } from '../../i18n/index.js';

function getArenaSubCommand(
  name: 'start' | 'stop' | 'status' | 'select',
): SlashCommand {
  const command = arenaCommand.subCommands?.find((item) => item.name === name);
  if (!command?.action) {
    throw new Error(`Arena subcommand "${name}" is missing an action`);
  }
  return command;
}

beforeEach(async () => {
  await setLanguageAsync('en');
});

afterAll(async () => {
  await setLanguageAsync('en');
});

describe('arenaCommand localization', () => {
  it('localizes descriptions and common errors in zh', async () => {
    await setLanguageAsync('zh');

    expect(arenaCommand.description).toBe('管理 Arena 会话');
    expect(getArenaSubCommand('stop').description).toBe('停止当前 Arena 会话');

    const stopContext = createMockCommandContext({
      executionMode: 'interactive',
      services: {
        config: {
          getArenaManager: vi.fn(() => null),
        } as never,
      },
    });
    const stopResult = await getArenaSubCommand('stop').action!(
      stopContext,
      '',
    );

    expect(stopResult).toEqual({
      type: 'message',
      messageType: 'error',
      content: '未找到正在运行的 Arena 会话。',
    });

    const selectContext = createMockCommandContext({
      executionMode: 'interactive',
      services: {
        config: {
          getArenaManager: vi.fn(() => ({
            getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
          })),
        } as never,
      },
    });
    const selectResult = await getArenaSubCommand('select').action!(
      selectContext,
      '',
    );

    expect(selectResult).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Arena 会话仍在运行中。请等待其完成，或先使用 /arena stop。',
    });
  });
});

describe('arenaCommand tool sandbox', () => {
  it.each(['start', 'stop', 'status', 'select'] as const)(
    'rejects %s before accessing an Arena runtime',
    async (name) => {
      const getArenaManager = vi.fn();
      const cleanupArenaRuntime = vi.fn();
      const context = createMockCommandContext({
        executionMode: 'interactive',
        services: {
          config: {
            getShellExecutionSandbox: () => ({ backend: 'bwrap' }),
            getArenaManager,
            cleanupArenaRuntime,
          } as never,
        },
      });
      expect(
        await getArenaSubCommand(name).action!(context, '--discard'),
      ).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Arena is unavailable in tool sandbox.',
      });
      expect(getArenaManager).not.toHaveBeenCalled();
      expect(cleanupArenaRuntime).not.toHaveBeenCalled();
    },
  );
});

describe('arenaCommand start subcommand', () => {
  it('rejects image-only models passed explicitly', async () => {
    const context = createMockCommandContext({
      executionMode: 'interactive',
      services: {
        config: {
          getArenaManager: vi.fn(() => null),
          getContentGeneratorConfig: vi.fn(() => undefined),
          getModelsConfig: vi.fn(() => ({
            getAvailableModelsForAuthType: vi.fn(() => [
              {
                id: 'qwen-image-2.0',
                label: 'Qwen Image 2.0',
                imageOnly: true,
              },
              { id: 'qwen-plus', label: 'Qwen Plus' },
            ]),
          })),
        } as never,
      },
    });

    const result = await getArenaSubCommand('start').action!(
      context,
      '--models qwen-image-2.0,qwen-plus "build a feature"',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Image-only model 'qwen-image-2.0' cannot be used in an Arena session.",
    });
  });
});

describe('arenaCommand stop subcommand', () => {
  let mockContext: CommandContext;
  let mockConfig: {
    getArenaManager: ReturnType<typeof vi.fn>;
    setArenaManager: ReturnType<typeof vi.fn>;
    cleanupArenaRuntime: ReturnType<typeof vi.fn>;
    getAgentsSettings: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getArenaManager: vi.fn(() => null),
      setArenaManager: vi.fn(),
      cleanupArenaRuntime: vi.fn().mockResolvedValue(undefined),
      getAgentsSettings: vi.fn(() => ({})),
    };

    mockContext = createMockCommandContext({
      invocation: {
        raw: '/arena stop',
        name: 'arena',
        args: 'stop',
      },
      executionMode: 'interactive',
      services: {
        config: mockConfig as never,
      },
    });
  });

  it('returns an error when no arena session is running', async () => {
    const stopCommand = getArenaSubCommand('stop');
    const result = await stopCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No running Arena session found.',
    });
  });

  it('opens stop dialog when a running session exists', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const stopCommand = getArenaSubCommand('stop');
    const result = (await stopCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_stop',
    });
  });

  it('opens stop dialog when a completed session exists', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const stopCommand = getArenaSubCommand('stop');
    const result = (await stopCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_stop',
    });
  });
});

describe('arenaCommand status subcommand', () => {
  let mockContext: CommandContext;
  let mockConfig: {
    getArenaManager: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getArenaManager: vi.fn(() => null),
    };

    mockContext = createMockCommandContext({
      invocation: {
        raw: '/arena status',
        name: 'arena',
        args: 'status',
      },
      executionMode: 'interactive',
      services: {
        config: mockConfig as never,
      },
    });
  });

  it('returns an error when no arena session exists', async () => {
    const statusCommand = getArenaSubCommand('status');
    const result = await statusCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No Arena session found. Start one with /arena start.',
    });
  });

  it('opens status dialog when a session exists', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const statusCommand = getArenaSubCommand('status');
    const result = (await statusCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_status',
    });
  });

  it('opens status dialog for completed session', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const statusCommand = getArenaSubCommand('status');
    const result = (await statusCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_status',
    });
  });
});

describe('arenaCommand select subcommand', () => {
  let mockContext: CommandContext;
  let mockConfig: {
    getArenaManager: ReturnType<typeof vi.fn>;
    setArenaManager: ReturnType<typeof vi.fn>;
    cleanupArenaRuntime: ReturnType<typeof vi.fn>;
    getAgentsSettings: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getArenaManager: vi.fn(() => null),
      setArenaManager: vi.fn(),
      cleanupArenaRuntime: vi.fn().mockResolvedValue(undefined),
      getAgentsSettings: vi.fn(() => ({})),
    };

    mockContext = createMockCommandContext({
      invocation: {
        raw: '/arena select',
        name: 'arena',
        args: 'select',
      },
      executionMode: 'interactive',
      services: {
        config: mockConfig as never,
      },
    });
  });

  it('returns error when no arena session exists', async () => {
    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No Arena session found. Start one with /arena start.',
    });
  });

  it('returns error when arena is still running', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'Arena session is still running. Wait for it to complete or use /arena stop first.',
    });
  });

  it('returns error when all agents failed', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.FAILED,
          model: { modelId: 'model-1' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'No successful agent results to select from. All agents failed or were cancelled.\n' +
        'Use /arena stop to end the session.',
    });
  });

  it('opens dialog when no args provided and agents have results', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'model-1' },
        },
        {
          agentId: 'agent-2',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'model-2' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_select',
    });
  });

  it('applies changes directly when model name is provided', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o', displayName: 'gpt-4o' },
        },
        {
          agentId: 'agent-2',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'claude-sonnet', displayName: 'claude-sonnet' },
        },
      ]),
      applyAgentResult: vi.fn().mockResolvedValue({ success: true }),
      cleanup: vi.fn().mockResolvedValue(undefined),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, 'gpt-4o');

    expect(mockManager.applyAgentResult).toHaveBeenCalledWith('agent-1');
    expect(mockConfig.cleanupArenaRuntime).toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Applied changes from gpt-4o to workspace. Arena session complete.',
    });
  });

  it('returns error when specified model not found', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o', displayName: 'gpt-4o' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, 'nonexistent');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No idle agent found matching "nonexistent".',
    });
  });

  it('asks for confirmation when --discard flag is used', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '--discard');

    expect(result).toEqual({
      type: 'confirm_action',
      prompt: 'Discard all Arena results and clean up worktrees?',
      originalInvocation: { raw: '/arena select' },
    });
  });

  it('discards results after --discard confirmation', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o' },
        },
      ]),
      cleanup: vi.fn().mockResolvedValue(undefined),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);
    mockContext.overwriteConfirmed = true;

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '--discard');

    expect(mockConfig.cleanupArenaRuntime).toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Arena results discarded. All worktrees cleaned up.',
    });
  });
});
