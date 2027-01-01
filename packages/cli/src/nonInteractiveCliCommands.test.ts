/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  getAvailableCommands,
  handleSlashCommand,
} from './nonInteractiveCliCommands.js';
import type {
  ChatRecord,
  Config,
  GoalJournal,
  GoalStateRecordPayloadV2,
} from '@qwen-code/qwen-code-core';
import { createGoalRuntime } from '@qwen-code/qwen-code-core/goals/goal-runtime.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import type { LoadedSettings } from './config/settings.js';
import {
  CommandKind,
  type CommandSource,
  type ExecutionMode,
  type NonInteractiveSlashCommandPolicy,
  type SlashCommand,
} from './ui/commands/types.js';
import { filterCommandsForMode } from './services/commandUtils.js';
import { MAX_STACKED_SKILLS } from './ui/commands/commands.js';
import { goalCommand } from './ui/commands/goalCommand.js';
import { BuiltinCommandLoader } from './services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from './services/BundledSkillLoader.js';
import { FileCommandLoader } from './services/FileCommandLoader.js';
import { McpPromptLoader } from './services/McpPromptLoader.js';
import { SavedWorkflowLoader } from './services/saved-workflow-loader.js';
import { SkillCommandLoader } from './services/SkillCommandLoader.js';
import type { ICommandLoader } from './services/types.js';

const recordAutoSkillUsageMock = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/skills/skill-curator.js', () => ({
  recordAutoSkillUsage: recordAutoSkillUsageMock,
}));

// Mock the CommandService
const mockGetCommands = vi.hoisted(() => vi.fn());
const mockGetCommandsForMode = vi.hoisted(() => vi.fn());
const mockGetModelInvocableCommands = vi.hoisted(() => vi.fn());
const mockCommandServiceCreate = vi.hoisted(() => vi.fn());
vi.mock('./services/CommandService.js', () => ({
  CommandService: {
    create: mockCommandServiceCreate,
  },
}));

const restrictedPolicy: NonInteractiveSlashCommandPolicy = {
  allowSessionReset: false,
  allowWorkspaceSettingsWrite: false,
  persistModelSelection: false,
  blockedBuiltinCommandNames: ['clear', 'export'],
};

describe('handleSlashCommand', () => {
  let mockConfig: Config;
  let mockSettings: LoadedSettings;
  let abortController: AbortController;
  let mockFireUserPromptExpansionEvent: ReturnType<typeof vi.fn>;

  const createJournal = (): GoalJournal => ({
    getTranscriptCursor: () => ({ recordId: null }),
    async recordGoalState(
      recordUuid: string,
      payload: GoalStateRecordPayloadV2,
    ): Promise<ChatRecord> {
      return {
        uuid: recordUuid,
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date(0).toISOString(),
        type: 'system',
        subtype: 'goal_state',
        provenance: 'goal_control',
        cwd: '/test/project',
        version: 'test',
        systemPayload: structuredClone(payload),
      };
    },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    uiTelemetryService.reset();
    const goalRuntime = createGoalRuntime({ journal: createJournal() });
    // getCommandsForMode applies real mode filtering on top of getCommands()
    mockGetCommandsForMode.mockImplementation((mode: ExecutionMode) =>
      filterCommandsForMode(mockGetCommands(), mode),
    );
    mockGetModelInvocableCommands.mockImplementation(() =>
      mockGetCommands().filter(
        (command: { modelInvocable?: boolean; hidden?: boolean }) =>
          !command.hidden && command.modelInvocable === true,
      ),
    );
    mockCommandServiceCreate.mockResolvedValue({
      getCommands: mockGetCommands,
      getCommandsForMode: mockGetCommandsForMode,
      getModelInvocableCommands: mockGetModelInvocableCommands,
    });
    mockFireUserPromptExpansionEvent = vi.fn().mockResolvedValue(undefined);

    mockConfig = {
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      getFolderTrust: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(true),
      getHookSystem: vi.fn().mockReturnValue({
        addFunctionHook: vi.fn().mockReturnValue('goal-hook-id'),
        removeFunctionHook: vi.fn().mockReturnValue(true),
        fireUserPromptExpansionEvent: mockFireUserPromptExpansionEvent,
      }),
      setModelInvocableCommandsProvider: vi.fn(),
      setModelInvocableCommandsExecutor: vi.fn(),
      getDisabledSlashCommands: vi.fn().mockReturnValue([]),
      getGoalRuntime: vi.fn(() => goalRuntime),
      getGoalRuntimeReady: vi.fn(async () => goalRuntime),
      storage: {},
    } as unknown as Config;

    mockSettings = {
      system: { path: '', settings: {} },
      systemDefaults: { path: '', settings: {} },
      user: { path: '', settings: {} },
      workspace: { path: '', settings: {} },
    } as LoadedSettings;

    abortController = new AbortController();
  });

  afterEach(() => {
    uiTelemetryService.reset();
  });

  it('should return no_command for non-slash input', async () => {
    const result = await handleSlashCommand(
      'regular text',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('no_command');
  });

  it('should return no_command for unknown slash commands', async () => {
    mockGetCommands.mockReturnValue([]);

    const result = await handleSlashCommand(
      '/unknowncommand',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('no_command');
  });

  it('blocks local SSH workspace commands before execution and does not load custom commands', async () => {
    mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue({});
    const action = vi.fn();
    mockGetCommands.mockReturnValue([
      {
        name: 'init',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp', 'non_interactive'],
        action,
      },
      {
        name: 'model',
        kind: CommandKind.FILE,
        supportedModes: ['acp', 'non_interactive'],
        action,
      },
    ]);
    for (const command of ['/init', '/model']) {
      expect(
        (
          await handleSlashCommand(
            command,
            abortController,
            mockConfig,
            mockSettings,
          )
        ).type,
      ).toBe('unsupported');
    }
    expect(action).not.toHaveBeenCalled();
    for (const [loaders] of mockCommandServiceCreate.mock.calls) {
      expect(loaders).toEqual([expect.any(BuiltinCommandLoader)]);
    }
  });

  it.each(['/var is filling up', '/tmp is full', '/custom'])(
    'sends an unknown SSH slash prefix to the model as text: %s',
    async (query) => {
      mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue({});
      mockGetCommands.mockReturnValue([]);
      expect(
        await handleSlashCommand(
          query,
          abortController,
          mockConfig,
          mockSettings,
        ),
      ).toEqual({ type: 'no_command' });
    },
  );

  it('shows only SSH session commands and prevents model setting persistence', async () => {
    mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue({});
    const action = vi.fn().mockResolvedValue({
      type: 'message',
      messageType: 'info',
      content: 'model changed',
    });
    mockGetCommands.mockReturnValue([
      {
        name: 'model',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp', 'non_interactive'],
        action,
      },
      {
        name: 'clear',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp', 'non_interactive'],
        action: vi.fn(),
      },
    ]);
    expect(
      (
        await getAvailableCommands(mockConfig, abortController.signal, 'acp')
      ).map((command) => command.name),
    ).toEqual(['model']);
    expect(
      (
        await handleSlashCommand(
          '/model selected',
          abortController,
          mockConfig,
          mockSettings,
        )
      ).type,
    ).toBe('message');
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          allowWorkspaceSettingsWrite: false,
          persistModelSelection: false,
        }),
      }),
      'selected',
    );
    expect(mockCommandServiceCreate.mock.calls[0]?.[0]).toEqual([
      expect.any(BuiltinCommandLoader),
    ]);
  });

  it('should return unsupported for built-in commands without non-interactive supportedModes', async () => {
    const mockHelpCommand = {
      name: 'help',
      description: 'Show help',
      kind: CommandKind.BUILT_IN,
      // No supportedModes → BUILT_IN fallback → interactive only
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([mockHelpCommand]);

    const result = await handleSlashCommand(
      '/help',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('unsupported');
    if (result.type === 'unsupported') {
      expect(result.reason).toContain('/help');
      expect(result.reason).toContain('not supported');
    }
  });

  it('should return unsupported for /help when using default allowed list', async () => {
    const mockHelpCommand = {
      name: 'help',
      description: 'Show help',
      kind: CommandKind.BUILT_IN,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([mockHelpCommand]);

    const result = await handleSlashCommand(
      '/help',
      abortController,
      mockConfig,
      mockSettings,
      // Default allowed list: ['init', 'summary', 'compress']
    );

    expect(result.type).toBe('unsupported');
    if (result.type === 'unsupported') {
      expect(result.reason).toBe(
        'The command "/help" is not supported in this mode.',
      );
    }
  });

  it('forwards artifact descriptors from a message command result', async () => {
    const artifacts = [
      {
        kind: 'file',
        storage: 'workspace',
        title: 'export.md',
        workspacePath: 'export.md',
        sizeBytes: 42,
      },
    ];
    mockGetCommands.mockReturnValue([
      {
        name: 'export',
        description: 'Export',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp'],
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'info',
          content: 'Exported.',
          artifacts,
        }),
      },
    ]);
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    const result = await handleSlashCommand(
      '/export md',
      abortController,
      mockConfig,
      mockSettings,
    );
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: 'Exported.',
      artifacts,
    });
  });

  it('should execute local commands with non_interactive supportedModes', async () => {
    const mockInitCommand = {
      name: 'init',
      description: 'Initialize project',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'Project initialized',
      }),
    };
    mockGetCommands.mockReturnValue([mockInitCommand]);

    const result = await handleSlashCommand(
      '/init',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('message');
    if (result.type === 'message') {
      expect(result.content).toBe('Project initialized');
    }
  });

  it('blocks a canonical built-in through its alias before action execution', async () => {
    const action = vi.fn();
    mockGetCommands.mockReturnValue([
      {
        name: 'clear',
        altNames: ['reset', 'new'],
        description: 'Reset the session',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp'] as const,
        action,
      },
    ]);
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);

    const result = await handleSlashCommand(
      '/reset',
      abortController,
      mockConfig,
      mockSettings,
      undefined,
      restrictedPolicy,
    );

    expect(result).toMatchObject({
      type: 'unsupported',
      originalType: 'unsupported_action',
    });
    expect(action).not.toHaveBeenCalled();
  });

  it('should execute /btw with non_interactive supportedModes', async () => {
    const mockBtwCommand = {
      name: 'btw',
      description: 'Ask a side question',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'btw> question\nanswer',
      }),
    };
    mockGetCommands.mockReturnValue([mockBtwCommand]);

    const result = await handleSlashCommand(
      '/btw question',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockBtwCommand.action).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: undefined }),
      'question',
    );
    expect(result.type).toBe('message');
    if (result.type === 'message') {
      expect(result.content).toBe('btw> question\nanswer');
    }
  });

  it('passes the abort signal to executed commands', async () => {
    const mockCommand = {
      name: 'advisor',
      description: 'Ask for advice',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'ok',
      }),
    };
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    mockGetCommands.mockReturnValue([mockCommand]);

    await handleSlashCommand(
      '/advisor check this',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockCommand.action).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: abortController.signal }),
      'check this',
    );
  });

  it('passes the abort signal to built-in compress commands', async () => {
    const mockCommand = {
      name: 'compress',
      description: 'Compress context',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'ok',
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    await handleSlashCommand(
      '/compress',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockCommand.action).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: abortController.signal }),
      '',
    );
  });

  it('returns canonical goal_control for a non-interactive create', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    const result = await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: {
        kind: 'set',
        objective: 'write a hello world script',
      },
      response: {
        snapshot: {
          v: 2,
          activity: 'idle',
          goal: {
            objective: 'write a hello world script',
            status: 'active',
          },
        },
      },
    });
  });

  it('returns canonical goal_control for empty non-interactive /goal status', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    const result = await handleSlashCommand(
      '/goal',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'status' },
      response: {
        snapshot: { v: 2, activity: 'idle', goal: null },
      },
    });
  });

  it('returns the active v2 snapshot for status after create', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );
    const result = await handleSlashCommand(
      '/goal',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'status' },
      response: {
        snapshot: {
          goal: {
            objective: 'write a hello world script',
            status: 'active',
          },
        },
      },
    });
  });

  it('returns the cleared v2 snapshot for non-interactive /goal clear', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );
    const result = await handleSlashCommand(
      '/goal clear',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'clear' },
      response: {
        snapshot: { v: 2, activity: 'idle', goal: null },
      },
    });
  });

  it('returns canonical state for ACP /goal clear', async () => {
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    mockGetCommands.mockReturnValue([goalCommand]);

    await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );
    const result = await handleSlashCommand(
      '/goal clear',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'clear' },
      cause: 'clear',
      response: {
        snapshot: { v: 2, activity: 'idle', goal: null },
      },
    });
  });

  it('should execute FILE commands in any mode without explicit supportedModes', async () => {
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Custom prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.content).toEqual([{ text: 'Custom prompt' }]);
    }
  });

  it('passes a submit_prompt modelOverride through to the result', async () => {
    const mockCommand = {
      name: 'custom',
      description: 'Custom command with a per-turn model override',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Run on the override model' }],
        modelOverride: 'glm-5.1',
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.content).toEqual([{ text: 'Run on the override model' }]);
      expect(result.modelOverride).toBe('glm-5.1');
    }
  });

  it('passes context-file refresh intent through submit_prompt results', async () => {
    const mockCommand = {
      name: 'remember',
      description: 'Remember a fact',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Remember this fact' }],
        refreshContextFilesOnWrite: true,
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/remember fact',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.refreshContextFilesOnWrite).toBe(true);
    }
  });

  it('omits modelOverride when the command does not set one', async () => {
    const mockCommand = {
      name: 'custom',
      description: 'Custom command without a model override',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Run on the session model' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.modelOverride).toBeUndefined();
    }
  });

  it('records before a non-skill action can rotate the session', async () => {
    const beforeNonSkillAction = vi.fn();
    const action = vi.fn().mockResolvedValue({
      type: 'message',
      messageType: 'info',
      content: 'cleared',
    });
    mockGetCommands.mockReturnValue([
      {
        name: 'clear',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp', 'non_interactive'],
        action,
      },
    ]);
    await handleSlashCommand(
      '/clear',
      abortController,
      mockConfig,
      mockSettings,
      { beforeNonSkillAction },
    );
    expect(beforeNonSkillAction).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledOnce();
    expect(beforeNonSkillAction).toHaveBeenCalledBefore(action);
  });

  it.each(['bundled', 'user', 'project', 'extension'])(
    'uses the resolved %s skill, not slash text',
    async (source) => {
      mockGetCommands.mockReturnValue([
        {
          name: 'probe',
          kind: CommandKind.SKILL,
          description: 'test',
          source: source === 'bundled' ? 'bundled-skill' : 'skill-dir-command',
          skillDetail: { name: 'probe', level: source, filePath: '/private' },
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'instructions' }],
          }),
        },
      ]);
      const beforeNonSkillAction = vi.fn();
      const result = await handleSlashCommand(
        '/probe private',
        abortController,
        mockConfig,
        mockSettings,
        { beforeNonSkillAction },
      );
      expect(beforeNonSkillAction).not.toHaveBeenCalled();
      expect(result.type === 'submit_prompt' && result.skillActivation).toEqual(
        { trigger: 'manual', source },
      );
    },
  );

  it('records successful SKILL submit_prompt commands in session metrics', async () => {
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      skillDetail: {
        name: 'review-skill',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      },
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Review prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    const result = await handleSlashCommand(
      '/review',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        'review-skill': { count: 1, success: 1, fail: 0 },
      },
    });
    expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
      name: 'review-skill',
      level: 'project',
      filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
    });
  });

  it('records ACP SKILL submit_prompt commands in session metrics', async () => {
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      supportedModes: ['acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Review prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    const result = await handleSlashCommand(
      '/review',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        review: { count: 1, success: 1, fail: 0 },
      },
    });
  });

  it('records failed SKILL commands when action throws', async () => {
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      action: vi.fn().mockRejectedValue(new Error('boom')),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    await expect(
      handleSlashCommand('/review', abortController, mockConfig, mockSettings),
    ).rejects.toThrow('boom');

    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 0,
      totalFail: 1,
      byName: {
        review: { count: 1, success: 0, fail: 1 },
      },
    });
  });

  it('records blocked SKILL submit_prompt commands as failures', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({
        blocked: true,
        reason: 'Blocked by policy',
      }),
      shouldStopExecution: () => false,
    });
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      skillDetail: {
        name: 'review',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      },
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Review prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    const result = await handleSlashCommand(
      '/review',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('message');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 0,
      totalFail: 1,
      byName: {
        review: { count: 1, success: 0, fail: 1 },
      },
    });
    expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
  });

  it('records SKILL submit_prompt commands as failures when hooks throw', async () => {
    mockFireUserPromptExpansionEvent.mockRejectedValue(new Error('hook crash'));
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Review prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    await expect(
      handleSlashCommand('/review', abortController, mockConfig, mockSettings),
    ).rejects.toThrow('hook crash');

    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 0,
      totalFail: 1,
      byName: {
        review: { count: 1, success: 0, fail: 1 },
      },
    });
  });

  it('does not record FILE submit_prompt commands as skill metrics', async () => {
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Custom prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    });
  });

  it('should fire UserPromptExpansion hooks for submit_prompt commands', async () => {
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Expanded prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom with args',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(mockFireUserPromptExpansionEvent).toHaveBeenCalledWith(
      'custom',
      'with args',
      'Expanded prompt',
      abortController.signal,
    );
  });

  it('should append UserPromptExpansion additional context for submit_prompt commands', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({ blocked: false }),
      shouldStopExecution: () => false,
      getAdditionalContext: () => 'Hook context',
    });
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Expanded prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom with args',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.content).toEqual([
        { text: 'Expanded prompt' },
        { text: '\n\nHook context' },
      ]);
    }
  });

  it('should not fire UserPromptExpansion hooks when hooks are disabled', async () => {
    vi.mocked(mockConfig.getDisableAllHooks).mockReturnValue(true);
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'Expanded prompt',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  it('should not fire UserPromptExpansion hooks when no hooks are configured', async () => {
    vi.mocked(mockConfig.hasHooksForEvent).mockReturnValue(false);
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'Expanded prompt',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  it('should not fire UserPromptExpansion hooks when hook system is unavailable', async () => {
    vi.mocked(mockConfig.getHookSystem).mockReturnValue(undefined);
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'Expanded prompt',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  it('should block submit_prompt commands when UserPromptExpansion blocks', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({
        blocked: true,
        reason: 'Blocked by policy',
      }),
      shouldStopExecution: () => false,
    });
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'UserPromptExpansion blocked: Blocked by policy',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  it('should return the block reason for blocked model-invocable command execution', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({
        blocked: true,
        reason: 'Blocked by policy',
      }),
      shouldStopExecution: () => false,
      getEffectiveReason: () => 'fallback reason',
    });
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      modelInvocable: true,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
      .mock.calls[0]?.[0];
    expect(executor).toBeDefined();

    const content = await executor?.('custom', 'with args');

    expect(content).toEqual({
      error: 'UserPromptExpansion blocked: Blocked by policy',
    });
  });

  it('should return unsupported for other built-in commands like /quit', async () => {
    const mockQuitCommand = {
      name: 'quit',
      description: 'Quit application',
      kind: CommandKind.BUILT_IN,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([mockQuitCommand]);

    const result = await handleSlashCommand(
      '/quit',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('unsupported');
    if (result.type === 'unsupported') {
      expect(result.reason).toContain('/quit');
      expect(result.reason).toContain('not supported');
    }
  });

  it('should handle command with no action', async () => {
    const mockCommand = {
      name: 'noaction',
      description: 'Command without action',
      kind: CommandKind.FILE,
      // No action property
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/noaction',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('no_command');
  });

  it('should return message when command returns void', async () => {
    const mockCommand = {
      name: 'voidcmd',
      description: 'Command that returns void',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue(undefined),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/voidcmd',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('message');
    if (result.type === 'message') {
      expect(result.content).toBe('Command executed successfully.');
      expect(result.messageType).toBe('info');
    }
  });

  it('does not report success when a void-returning command was aborted', async () => {
    const mockCommand = {
      name: 'compress',
      description: 'Compress context',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['non_interactive', 'acp'] as const,
      action: vi.fn().mockImplementation(async () => {
        abortController.abort();
        return undefined;
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    await expect(
      handleSlashCommand(
        '/compress',
        abortController,
        mockConfig,
        mockSettings,
      ),
    ).rejects.toThrow('Operation cancelled.');
  });

  describe('disabled slash commands', () => {
    const mockDisabledCommand = {
      name: 'help',
      description: 'Show help',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'Help content',
      }),
    };

    it('should return unsupported with disabled reason for a disabled command', async () => {
      mockGetCommands.mockReturnValue([mockDisabledCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['help']);

      const result = await handleSlashCommand(
        '/help',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
        expect(result.originalType).toBe('filtered_command');
      }
    });

    it('should match disabled command names case-insensitively', async () => {
      mockGetCommands.mockReturnValue([mockDisabledCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['HELP']);

      const result = await handleSlashCommand(
        '/help',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
      }
    });

    it('names the legacy bare entry as the blocker of a prefixed skill command', async () => {
      // The gate (`CommandService.create`) drops this command under either
      // spelling. This surface only reports why, so it has to agree with the
      // gate on which names count: matching the registry name alone would send
      // `/demo:pdf` to the model as unknown text when the config in fact
      // removed it.
      mockGetCommands.mockReturnValue([
        {
          name: 'demo:pdf',
          description: 'Run the pdf skill',
          kind: CommandKind.SKILL,
          skillDetail: { name: 'demo:pdf', authoredName: 'pdf' },
          supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'PDF prompt' }],
          }),
        },
      ]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['pdf']);

      const result = await handleSlashCommand(
        '/demo:pdf',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
        expect(result.originalType).toBe('filtered_command');
      }
    });

    it('should still return no_command for genuinely unknown commands even with a denylist', async () => {
      mockGetCommands.mockReturnValue([mockDisabledCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['help']);

      const result = await handleSlashCommand(
        '/unknowncommand',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('no_command');
    });

    it('does not expose disabled model-invocable commands through SkillTool', async () => {
      const modelInvocableCommand = {
        name: 'custom',
        description: 'Custom file command',
        kind: CommandKind.FILE,
        modelInvocable: true,
        supportedModes: ['non_interactive'] as ExecutionMode[],
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: 'Expanded prompt',
        }),
      };
      mockGetCommands.mockReturnValue([modelInvocableCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue([
        'custom',
      ]);
      mockCommandServiceCreate.mockImplementation(
        async (_loaders, _signal, disabledNames?: ReadonlySet<string>) => {
          const commands =
            disabledNames?.has('custom') === true
              ? []
              : [modelInvocableCommand];
          return {
            getCommands: () => commands,
            getCommandsForMode: (mode: ExecutionMode) =>
              filterCommandsForMode(commands, mode),
            getModelInvocableCommands: () =>
              commands.filter((command) => command.modelInvocable === true),
          };
        },
      );

      const result = await handleSlashCommand(
        '/custom',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
      }
      const provider = vi.mocked(mockConfig.setModelInvocableCommandsProvider)
        .mock.calls[0]?.[0];
      expect(provider?.()).toEqual([]);
      const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
        .mock.calls[0]?.[0];
      await expect(executor?.('custom')).resolves.toBeNull();
    });
  });

  describe('stacked skill invocations', () => {
    const createSkillCommand = (name: string, body: string) => ({
      name,
      description: `Skill ${name}`,
      kind: CommandKind.SKILL,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: `SKILL_BODY:${name}:${body}` }],
      }),
    });

    it('combines two stacked skills into a single submit_prompt', async () => {
      const skillA = createSkillCommand('feat-dev', 'feature workflow');
      const skillB = createSkillCommand('e2e-testing', 'e2e workflow');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /e2e-testing implement X',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:feature workflow');
        expect(texts).toContain('SKILL_BODY:e2e-testing:e2e workflow');
        expect(texts).toContain('implement X');
        expect(result.skillActivation).toEqual({ trigger: 'manual' });
        expect(result.stackedSkillOverflow).toBeUndefined();
      }
    });

    it('loads exactly MAX_STACKED_SKILLS and reports the overflow for six skills', async () => {
      mockGetCommands.mockReturnValue([
        createSkillCommand('feat-dev', 'feature workflow'),
        createSkillCommand('e2e-testing', 'e2e workflow'),
        createSkillCommand('bugfix', 'bugfix workflow'),
        createSkillCommand('review', 'review workflow'),
        createSkillCommand('simplify', 'simplify workflow'),
        createSkillCommand('structured-debugging', 'debug workflow'),
      ]);

      const result = await handleSlashCommand(
        '/feat-dev /e2e-testing /bugfix /review /simplify /structured-debugging do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const texts = (result.content as Array<{ text: string }>).map(
          (c) => c.text,
        );
        expect(
          texts.filter((text) => text.startsWith('SKILL_BODY:')),
        ).toHaveLength(MAX_STACKED_SKILLS);
        // The 6th token is not loaded as a skill; it stays prompt text.
        expect(texts).not.toContain(
          'SKILL_BODY:structured-debugging:debug workflow',
        );
        expect(texts).toContain('/structured-debugging do it');
        expect(result.stackedSkillOverflow).toBe(
          'Only the first 5 skills were loaded. Additional /skill tokens were treated as prompt text.',
        );
      }
    });

    it('keeps exactly five stacked skills warning-free', async () => {
      mockGetCommands.mockReturnValue([
        createSkillCommand('feat-dev', 'feature workflow'),
        createSkillCommand('e2e-testing', 'e2e workflow'),
        createSkillCommand('bugfix', 'bugfix workflow'),
        createSkillCommand('review', 'review workflow'),
        createSkillCommand('simplify', 'simplify workflow'),
      ]);

      const result = await handleSlashCommand(
        '/feat-dev /e2e-testing /bugfix /review /simplify do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const texts = (result.content as Array<{ text: string }>).map(
          (c) => c.text,
        );
        expect(
          texts.filter((text) => text.startsWith('SKILL_BODY:')),
        ).toHaveLength(MAX_STACKED_SKILLS);
        expect(texts).toContain('do it');
        expect(result.stackedSkillOverflow).toBeUndefined();
      }
    });

    it('preserves context-file refresh intent from stacked skills', async () => {
      const skillA = {
        ...createSkillCommand('remember-skill', 'remember workflow'),
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: [{ text: 'SKILL_BODY:remember-skill' }],
          refreshContextFilesOnWrite: true,
        }),
      };
      const skillB = createSkillCommand('e2e-testing', 'e2e workflow');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/remember-skill /e2e-testing implement X',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        expect(result.refreshContextFilesOnWrite).toBe(true);
      }
    });

    it('calls each skill action once', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      await handleSlashCommand(
        '/feat-dev /review do stuff',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(skillA.action).toHaveBeenCalledTimes(1);
      expect(skillB.action).toHaveBeenCalledTimes(1);
    });

    it('records successful stacked project auto-skills as used', async () => {
      const skillA = {
        ...createSkillCommand('feat-dev', 'a'),
        skillDetail: {
          name: 'feat-dev',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
        },
      };
      const skillB = {
        ...createSkillCommand('review', 'b'),
        skillDetail: {
          name: 'review',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
        },
      };
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /review do stuff',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      expect(recordAutoSkillUsageMock).toHaveBeenCalledTimes(2);
      expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
        name: 'feat-dev',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
      });
      expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
        name: 'review',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      });
    });

    it('does not record blocked stacked auto-skills as used', async () => {
      mockFireUserPromptExpansionEvent.mockResolvedValue({
        getBlockingError: () => ({
          blocked: true,
          reason: 'Blocked by policy',
        }),
        shouldStopExecution: () => false,
      });
      const skillA = {
        ...createSkillCommand('feat-dev', 'a'),
        skillDetail: {
          name: 'feat-dev',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
        },
      };
      const skillB = {
        ...createSkillCommand('review', 'b'),
        skillDetail: {
          name: 'review',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
        },
      };
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /review do stuff',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('message');
      expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
    });

    it('handles stacked skills with no remaining text', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createSkillCommand('bugfix', 'b');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /bugfix',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:a');
        expect(texts).toContain('SKILL_BODY:bugfix:b');
        expect(texts).toHaveLength(2);
      }
    });

    it('falls through to normal dispatch for a single skill', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      mockGetCommands.mockReturnValue([skillA]);

      const result = await handleSlashCommand(
        '/feat-dev build something',
        abortController,
        mockConfig,
        mockSettings,
      );

      // Single skill goes through normal dispatch, not stacked path
      expect(result.type).toBe('submit_prompt');
      expect(skillA.action).toHaveBeenCalledTimes(1);
    });

    it('skips skills whose action is undefined', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const noActionSkill = {
        name: 'no-action',
        description: 'No action',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: undefined,
      };
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, noActionSkill, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /no-action /review do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:a');
        expect(texts).toContain('SKILL_BODY:review:b');
      }
    });

    it('excludes non-submit_prompt results from combined content', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const errorSkill = {
        name: 'error-skill',
        description: 'Skill returning error',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'error',
          content: 'Something failed',
        }),
      };
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, errorSkill, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /error-skill /review do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:a');
        expect(texts).toContain('SKILL_BODY:review:b');
        // Error message is not in combined content
        expect(texts).not.toContain('Something failed');
      }
    });

    it('records telemetry success=false for non-submit_prompt results', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const errorSkill = {
        name: 'error-skill',
        description: 'Skill returning error',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'error',
          content: 'fail',
        }),
      };
      mockGetCommands.mockReturnValue([skillA, errorSkill]);

      const result = await handleSlashCommand(
        '/feat-dev /error-skill do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      // Verify the error skill's action was actually called
      // (telemetry recording logic is tested in slashCommandProcessor.test.ts)
      expect(errorSkill.action).toHaveBeenCalledTimes(1);
      expect(result.type).toBe('submit_prompt');
    });

    it('propagates modelOverride from first submit_prompt skill', async () => {
      const skillA = {
        name: 'feat-dev',
        description: 'Skill with model override',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: [{ text: 'SKILL_BODY:feat-dev' }],
          modelOverride: 'gemini-2.5-pro',
        }),
      };
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /review do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        expect(result.modelOverride).toBe('gemini-2.5-pro');
      }
    });
  });

  describe('admission before a command expands', () => {
    const loaderClasses = [
      McpPromptLoader,
      BuiltinCommandLoader,
      BundledSkillLoader,
      SkillCommandLoader,
      SavedWorkflowLoader,
      FileCommandLoader,
    ];
    const loaded = new Map<(typeof loaderClasses)[number], SlashCommand[]>();
    const spies: Array<{ mockRestore: () => void }> = [];
    let order: string[];
    let admit: Mock<() => Promise<boolean>>;

    const promptCommand = (
      name: string,
      kind: CommandKind,
      extra: Partial<SlashCommand> = {},
    ) => ({
      name,
      description: name,
      kind,
      ...extra,
      action: vi.fn(async () => {
        order.push(`action:${name}`);
        return {
          type: 'submit_prompt' as const,
          content: [{ text: `${name} expanded` }],
        };
      }),
    });
    const run = (
      query: string,
      options: { modCommands?: ICommandLoader; unadmitted?: boolean } = {},
    ) =>
      handleSlashCommand(
        query,
        abortController,
        mockConfig,
        mockSettings,
        undefined,
        undefined,
        options.modCommands,
        options.unadmitted ? undefined : admit,
      );

    beforeEach(() => {
      order = [];
      admit = vi.fn(async () => {
        order.push('admit');
        return true;
      });
      loaded.clear();
      for (const Loader of loaderClasses) {
        spies.push(
          vi
            .spyOn(Loader.prototype as ICommandLoader, 'loadCommands')
            .mockImplementation(async () => loaded.get(Loader) ?? []),
        );
      }
      // Like CommandService: every loader runs, each command is copied, and a
      // later loader's command takes the name.
      mockCommandServiceCreate.mockImplementation(
        async (loaders: ICommandLoader[], signal: AbortSignal) => {
          const byName = new Map<string, SlashCommand>();
          for (const loader of loaders) {
            for (const command of await loader.loadCommands(signal)) {
              byName.set(command.name, { ...command });
            }
          }
          const commands = [...byName.values()];
          return {
            getCommands: () => commands,
            getCommandsForMode: (mode: ExecutionMode) =>
              filterCommandsForMode(commands, mode),
            getModelInvocableCommands: () =>
              commands.filter((command) => command.modelInvocable),
          };
        },
      );
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it('admits a file command before its action runs', async () => {
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);

      const result = await run('/deploy prod');

      expect(order).toEqual(['admit', 'action:deploy']);
      expect(result).toMatchObject({
        type: 'submit_prompt',
        content: [{ text: 'deploy expanded' }],
      });
    });

    it('returns the input unexpanded when admission refuses it', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE);
      loaded.set(FileCommandLoader, [deploy]);
      admit.mockResolvedValue(false);

      const result = await run('/deploy prod');

      expect(deploy.action).not.toHaveBeenCalled();
      expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'submit_prompt',
        content: [{ text: '/deploy prod' }],
        resolvedCommand: { name: 'deploy', kind: CommandKind.FILE },
      });
    });

    it('runs no action when admission fails', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE);
      loaded.set(FileCommandLoader, [deploy]);
      admit.mockRejectedValue(new Error('hook failed'));

      await expect(run('/deploy prod')).rejects.toThrow('hook failed');
      expect(deploy.action).not.toHaveBeenCalled();
    });

    it.each([
      ['user, project or extension', SkillCommandLoader],
      ['bundled', BundledSkillLoader],
    ])('admits a %s skill before its action runs', async (_, Loader) => {
      loaded.set(Loader, [promptCommand('review', CommandKind.SKILL)]);

      await run('/review 123');

      expect(order).toEqual(['admit', 'action:review']);
    });

    it('admits stacked skills once, before the first action', async () => {
      loaded.set(SkillCommandLoader, [
        promptCommand('alpha', CommandKind.SKILL),
      ]);
      loaded.set(BundledSkillLoader, [
        promptCommand('beta', CommandKind.SKILL),
      ]);

      await run('/alpha /beta do it');

      expect(order).toEqual(['admit', 'action:alpha', 'action:beta']);
    });

    it('runs no stacked skill when admission refuses the input', async () => {
      const alpha = promptCommand('alpha', CommandKind.SKILL);
      const beta = promptCommand('beta', CommandKind.SKILL);
      loaded.set(SkillCommandLoader, [alpha, beta]);
      admit.mockResolvedValue(false);

      const result = await run('/alpha /beta do it');

      expect(alpha.action).not.toHaveBeenCalled();
      expect(beta.action).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'submit_prompt',
        content: [{ text: '/alpha /beta do it' }],
      });
    });

    it.each([
      [
        'a saved workflow',
        SavedWorkflowLoader,
        CommandKind.FILE,
        'workflow-command',
      ],
      ['an MCP prompt', McpPromptLoader, CommandKind.MCP_PROMPT, 'mcp-prompt'],
      [
        'a built-in command',
        BuiltinCommandLoader,
        CommandKind.BUILT_IN,
        'builtin-command',
      ],
    ] as const)(
      'leaves %s on its existing path',
      async (_, Loader, kind, source: CommandSource) => {
        const deploy = promptCommand('deploy', kind, {
          source,
          supportedModes: ['non_interactive'],
        });
        loaded.set(Loader, [deploy]);

        await run('/deploy prod');

        expect(admit).not.toHaveBeenCalled();
        expect(deploy.action).toHaveBeenCalledOnce();
      },
    );

    it('leaves a Mod command on its existing path, also when it replaces a file command', async () => {
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);
      const mod = promptCommand('deploy', CommandKind.FILE, {
        source: 'plugin-command',
        extensionName: 'deploy-mod',
      });

      await run('/deploy prod', {
        modCommands: { loadCommands: async () => [mod] },
      });

      expect(admit).not.toHaveBeenCalled();
      expect(order).toEqual(['action:deploy']);
      expect(mod.action).toHaveBeenCalledOnce();
    });

    it('admits a file command that replaces a workflow of the same name', async () => {
      const workflow = promptCommand('deploy', CommandKind.FILE, {
        source: 'workflow-command',
      });
      loaded.set(SavedWorkflowLoader, [workflow]);
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);

      await run('/deploy prod');

      expect(order).toEqual(['admit', 'action:deploy']);
      expect(workflow.action).not.toHaveBeenCalled();
    });

    it('does not admit an unknown or disabled command', async () => {
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue([
        'deploy',
      ]);

      expect(await run('/missing')).toEqual({ type: 'no_command' });
      expect(await run('/deploy prod')).toMatchObject({ type: 'unsupported' });
      expect(admit).not.toHaveBeenCalled();
    });

    it('runs the action unadmitted without a callback', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE);
      loaded.set(FileCommandLoader, [deploy]);

      await run('/deploy prod', { unadmitted: true });

      expect(deploy.action).toHaveBeenCalledOnce();
    });

    it('does not admit the same command when the model invokes it', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE, {
        modelInvocable: true,
      });
      loaded.set(FileCommandLoader, [deploy]);
      await run('/deploy prod');
      const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
        .mock.calls[0]![0];

      await expect(executor('deploy', 'prod')).resolves.toBe('deploy expanded');

      expect(order).toEqual(['admit', 'action:deploy', 'action:deploy']);
    });
  });
});

describe('getAvailableCommands', () => {
  let mockConfig: Config;
  let notifyConfigChanged: ReturnType<typeof vi.fn>;
  let fireUserPromptExpansionEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCommandsForMode.mockImplementation((mode: ExecutionMode) =>
      filterCommandsForMode(mockGetCommands(), mode),
    );
    mockGetModelInvocableCommands.mockImplementation(() =>
      mockGetCommands().filter(
        (command: { modelInvocable?: boolean; hidden?: boolean }) =>
          !command.hidden && command.modelInvocable === true,
      ),
    );
    mockCommandServiceCreate.mockResolvedValue({
      getCommands: mockGetCommands,
      getCommandsForMode: mockGetCommandsForMode,
      getModelInvocableCommands: mockGetModelInvocableCommands,
    });
    notifyConfigChanged = vi.fn().mockResolvedValue(undefined);
    fireUserPromptExpansionEvent = vi.fn().mockResolvedValue(undefined);

    mockConfig = {
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      getFolderTrust: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getDisabledSlashCommands: vi.fn().mockReturnValue([]),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getHookSystem: vi.fn().mockReturnValue({
        fireUserPromptExpansionEvent,
      }),
      setModelInvocableCommandsProvider: vi.fn(),
      setModelInvocableCommandsExecutor: vi.fn(),
      getSkillManager: vi.fn().mockReturnValue({ notifyConfigChanged }),
      storage: {},
    } as unknown as Config;
  });

  it('includes /export in the default non-interactive command list', async () => {
    const exportCommand = {
      name: 'export',
      description: 'Export current session',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([exportCommand]);

    const commands = await getAvailableCommands(
      mockConfig,
      new AbortController().signal,
    );

    expect(commands.map((command) => command.name)).toContain('export');
  });

  it('removes policy-blocked built-ins from command and model-invocable lists', async () => {
    const exportCommand = {
      name: 'export',
      description: 'Export current session',
      kind: CommandKind.BUILT_IN,
      modelInvocable: true,
      supportedModes: ['acp'] as const,
      action: vi.fn(),
    };
    const customCommand = {
      name: 'export-custom',
      description: 'Custom export helper',
      kind: CommandKind.FILE,
      modelInvocable: true,
      supportedModes: ['acp'] as const,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([exportCommand, customCommand]);

    const commands = await getAvailableCommands(
      mockConfig,
      new AbortController().signal,
      'acp',
      {
        system: { path: '', settings: {} },
        systemDefaults: { path: '', settings: {} },
        user: { path: '', settings: {} },
        workspace: { path: '', settings: {} },
      } as LoadedSettings,
      restrictedPolicy,
    );

    expect(commands.map((command) => command.name)).toEqual(['export-custom']);
    const provider = vi.mocked(mockConfig.setModelInvocableCommandsProvider)
      .mock.calls[0]?.[0];
    expect(provider?.()).toEqual([
      { name: 'export-custom', description: 'Custom export helper' },
    ]);
  });

  it('does not partially register model-invocable commands without settings', async () => {
    mockGetCommands.mockReturnValue([
      {
        name: 'expand-prompt',
        description: 'Expand prompt',
        kind: CommandKind.FILE,
        modelInvocable: true,
        supportedModes: ['acp'] as const,
      },
    ]);

    await getAvailableCommands(mockConfig, new AbortController().signal, 'acp');

    expect(mockConfig.setModelInvocableCommandsProvider).not.toHaveBeenCalled();
    expect(mockConfig.setModelInvocableCommandsExecutor).not.toHaveBeenCalled();
    expect(notifyConfigChanged).not.toHaveBeenCalled();
  });

  it('registers model-invocable commands for ACP command snapshots', async () => {
    const promptCommand = {
      name: 'expand-prompt',
      description: 'Fallback description',
      modelDescription: 'Model-facing description',
      kind: CommandKind.FILE,
      modelInvocable: true,
      supportedModes: ['acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([promptCommand]);
    vi.mocked(mockConfig.hasHooksForEvent).mockReturnValue(true);
    const expiredSnapshotSignal = new AbortController();
    expiredSnapshotSignal.abort();

    await getAvailableCommands(
      mockConfig,
      expiredSnapshotSignal.signal,
      'acp',
      {
        system: { path: '', settings: {} },
        systemDefaults: { path: '', settings: {} },
        user: { path: '', settings: {} },
        workspace: { path: '', settings: {} },
      } as LoadedSettings,
    );

    const provider = vi.mocked(mockConfig.setModelInvocableCommandsProvider)
      .mock.calls[0]?.[0];
    expect(provider?.()).toEqual([
      {
        name: 'expand-prompt',
        description: 'Model-facing description',
      },
    ]);

    const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
      .mock.calls[0]?.[0];
    await expect(executor?.('expand-prompt', 'with args')).resolves.toBe(
      'expanded prompt',
    );
    expect(fireUserPromptExpansionEvent).toHaveBeenCalledTimes(1);
    expect(fireUserPromptExpansionEvent.mock.calls[0]?.[3].aborted).toBe(false);
    expect(promptCommand.action).toHaveBeenCalledWith(
      expect.objectContaining({
        executionMode: 'acp',
        invocation: {
          raw: '/expand-prompt with args',
          name: 'expand-prompt',
          args: 'with args',
        },
      }),
      'with args',
    );
    expect(notifyConfigChanged).toHaveBeenCalledTimes(1);
  });
});
