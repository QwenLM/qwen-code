/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import {
  MAX_STACKED_SKILLS,
  parseSlashCommand,
  parseStackedSlashCommands,
} from './ui/commands/commands.js';
import type {
  Config,
  GoalStateCause,
  GoalStateResponse,
  ToolArtifact,
} from '@qwen-code/qwen-code-core';
import { Logger } from '@qwen-code/qwen-code-core/core/logger.js';
import { recordSkillInvocation } from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { CommandService } from './services/CommandService.js';
import type { ICommandLoader } from './services/types.js';
import { commandRestrictionNames } from './services/commandUtils.js';
import { BuiltinCommandLoader } from './services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from './services/BundledSkillLoader.js';
import { FileCommandLoader } from './services/FileCommandLoader.js';
import { SavedWorkflowLoader } from './services/saved-workflow-loader.js';
import { McpPromptLoader } from './services/McpPromptLoader.js';
import {
  recordAutoSkillCommandUsage,
  SkillCommandLoader,
} from './services/SkillCommandLoader.js';
import {
  type CommandContext,
  CommandKind,
  skillInvocation,
  type GoalCommandOperation,
  type SlashCommand,
  type SlashCommandActionReturn,
  type ExecutionMode,
  type NonInteractiveSlashCommandPolicy,
} from './ui/commands/types.js';
import { createNonInteractiveUI } from './ui/noninteractive/nonInteractiveUi.js';
import type {
  ContextCompressionMeta,
  ContextCompressionNotice,
  HistoryItemWithoutId,
} from './ui/types.js';
import type { LoadedSettings } from './config/settings.js';
import type { SessionStatsState } from './ui/contexts/SessionContext.js';
import { t } from './i18n/index.js';
import {
  isSshSessionCommandAllowed,
  SSH_SLASH_COMMAND_POLICY,
} from './acp-integration/ssh-workspace-guards.js';
import {
  appendUserPromptExpansionAdditionalContext,
  formatUserPromptExpansionBlockedMessage,
  serializeUserPromptExpansionPrompt,
} from './utils/userPromptExpansionHook.js';

const debugLogger = createDebugLogger('NON_INTERACTIVE_COMMANDS');

type CommandServiceInstance = Awaited<ReturnType<typeof CommandService.create>>;

function getSkillCommandName(command: SlashCommand): string {
  return command.skillDetail?.name ?? command.name;
}

export function isCommandAllowedByPolicy(
  command: Pick<SlashCommand, 'kind' | 'name'>,
  policy?: NonInteractiveSlashCommandPolicy,
): boolean {
  if (
    policy === SSH_SLASH_COMMAND_POLICY &&
    !isSshSessionCommandAllowed(command)
  )
    return false;
  if (!policy || command.kind !== CommandKind.BUILT_IN) return true;
  if (command.name === 'clear' && !policy.allowSessionReset) return false;
  return !policy.blockedBuiltinCommandNames.includes(command.name);
}

/**
 * Result of handling a slash command in non-interactive mode.
 *
 * Supported types:
 * - 'submit_prompt': Submits content to the model (supports all modes)
 * - 'message': Returns a single message (supports non-interactive JSON/text only)
 * - 'stream_messages': Streams multiple messages (supports ACP only)
 * - 'goal_control': Returns the canonical Goal control result
 * - 'unsupported': Command cannot be executed in this mode
 * - 'no_command': No command was found or executed
 */
export type NonInteractiveSlashCommandResult = (
  | {
      type: 'submit_prompt';
      skillActivation?: import('@qwen-code/qwen-code-core/services/user-input-record-payloads.js').SkillActivation;
      content: PartListUnion;
      outputHistoryItems?: HistoryItemWithoutId[];
      /** Per-turn model id (e.g. inline `/model <id> <prompt>`); no session change. */
      modelOverride?: string;
      refreshContextFilesOnWrite?: boolean;
      /**
       * Warning text when more `/skill` tokens were stacked than
       * MAX_STACKED_SKILLS. The prompt still runs; consumers surface this as a
       * warning, never as an error.
       */
      stackedSkillOverflow?: string;
    }
  | {
      type: 'message';
      messageType: 'info' | 'warning' | 'error';
      content: string;
      artifacts?: ToolArtifact[];
      outputHistoryItems?: HistoryItemWithoutId[];
    }
  | {
      type: 'stream_messages';
      messages: AsyncGenerator<
        {
          messageType: 'info' | 'warning' | 'error';
          content: string;
          /** See {@link ContextCompressionMeta}; set by the compression commands. */
          contextCompression?: ContextCompressionMeta;
          /** See {@link ContextCompressionNotice}; the note keeps its own key. */
          contextCompressionNotice?: ContextCompressionNotice;
        },
        void,
        unknown
      >;
    }
  | {
      type: 'goal_control';
      operation: GoalCommandOperation;
      response: GoalStateResponse;
      cause?: GoalStateCause;
    }
  | {
      type: 'unsupported';
      reason: string;
      originalType: string;
    }
  | {
      type: 'no_command';
    }
) & {
  /** Present when a command was resolved and executed. */
  resolvedCommand?: ResolvedSlashCommandInfo;
};

/**
 * The command the processor actually resolved the input to — shadowing-aware.
 * Callers that gate behavior on "which command ran" (e.g. the ACP recording
 * gate for the built-in `advisor`) must use this, not the raw input token:
 * a user-defined command named `advisor` shadows the built-in.
 */
export interface ResolvedSlashCommandInfo {
  name: string;
  kind: CommandKind;
}

/**
 * Converts a SlashCommandActionReturn to a NonInteractiveSlashCommandResult.
 *
 * Only the following result types are supported in non-interactive mode:
 * - submit_prompt: Submits content to the model (all modes)
 * - message: Returns a single message (non-interactive JSON/text only)
 * - stream_messages: Streams multiple messages (ACP only)
 * - goal_control: Returns a canonical Goal control result
 *
 * All other result types are converted to 'unsupported'.
 *
 * @param result The result from executing a slash command action
 * @returns A NonInteractiveSlashCommandResult describing the outcome
 */
function handleCommandResult(
  result: SlashCommandActionReturn,
  outputHistoryItems?: HistoryItemWithoutId[],
): NonInteractiveSlashCommandResult {
  switch (result.type) {
    case 'submit_prompt':
      return {
        type: 'submit_prompt',
        content: result.content,
        ...(result.modelOverride
          ? { modelOverride: result.modelOverride }
          : {}),
        ...(result.refreshContextFilesOnWrite
          ? { refreshContextFilesOnWrite: true }
          : {}),
        ...(outputHistoryItems?.length ? { outputHistoryItems } : {}),
      };

    case 'message':
      return {
        type: 'message',
        messageType: result.messageType,
        content: result.content,
        ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
        ...(outputHistoryItems?.length ? { outputHistoryItems } : {}),
      };

    case 'stream_messages':
      return {
        type: 'stream_messages',
        messages: result.messages,
      };

    case 'goal_control':
      return {
        type: 'goal_control',
        operation: result.operation,
        response: result.response,
        ...(result.cause ? { cause: result.cause } : {}),
      };

    /**
     * Currently return types below are never generated due to the
     * whitelist of allowed slash commands in ACP and non-interactive mode.
     * We'll try to add more supported return types in the future.
     */
    case 'tool':
      return {
        type: 'unsupported',
        reason:
          'Tool execution from slash commands is not supported in non-interactive mode.',
        originalType: 'tool',
      };

    case 'quit':
      return {
        type: 'unsupported',
        reason:
          'Quit command is not supported in non-interactive mode. The process will exit naturally after completion.',
        originalType: 'quit',
      };

    case 'dialog':
      return {
        type: 'unsupported',
        reason: `Dialog '${result.dialog}' cannot be opened in non-interactive mode.`,
        originalType: 'dialog',
      };

    case 'load_history':
      return {
        type: 'unsupported',
        reason:
          'Loading history is not supported in non-interactive mode. Each invocation starts with a fresh context.',
        originalType: 'load_history',
      };

    case 'confirm_shell_commands':
      return {
        type: 'unsupported',
        reason:
          'Shell command confirmation is not supported in non-interactive mode. Use YOLO mode or pre-approve commands.',
        originalType: 'confirm_shell_commands',
      };

    case 'confirm_action':
      return {
        type: 'unsupported',
        reason:
          'Action confirmation is not supported in non-interactive mode. Commands requiring confirmation cannot be executed.',
        originalType: 'confirm_action',
      };

    default: {
      // Exhaustiveness check
      const _exhaustive: never = result;
      return {
        type: 'unsupported',
        reason: `Unknown command result type: ${(_exhaustive as SlashCommandActionReturn).type}`,
        originalType: 'unknown',
      };
    }
  }
}

async function fireUserPromptExpansionHook(
  config: Config,
  commandName: string,
  commandArgs: string,
  content: PartListUnion,
  signal: AbortSignal,
): Promise<{
  blockedResult?: NonInteractiveSlashCommandResult;
  content: PartListUnion;
}> {
  if (
    config.getDisableAllHooks?.() ||
    !(config.hasHooksForEvent?.('UserPromptExpansion') ?? false)
  ) {
    return { content };
  }

  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    return { content };
  }

  const output = await hookSystem.fireUserPromptExpansionEvent(
    commandName,
    commandArgs,
    serializeUserPromptExpansionPrompt(content),
    signal,
  );
  if (!output) {
    return { content };
  }

  const blockingError = output.getBlockingError();
  if (blockingError.blocked || output.shouldStopExecution()) {
    return {
      blockedResult: {
        type: 'message',
        messageType: 'error',
        content: formatUserPromptExpansionBlockedMessage(
          blockingError.reason || output.getEffectiveReason(),
        ),
      },
      content,
    };
  }

  return {
    content: appendUserPromptExpansionAdditionalContext(
      content,
      output.getAdditionalContext(),
    ),
  };
}

async function registerModelInvocableCommands(
  commandService: CommandServiceInstance,
  config: Config,
  executionMode: ExecutionMode,
  settings?: LoadedSettings,
  executionPolicy?: NonInteractiveSlashCommandPolicy,
): Promise<void> {
  if (!settings) {
    return;
  }

  config.setModelInvocableCommandsProvider(() =>
    commandService
      .getModelInvocableCommands()
      .filter((cmd) => isCommandAllowedByPolicy(cmd, executionPolicy))
      .map((cmd) => ({
        name: cmd.name,
        description: cmd.modelDescription ?? cmd.description,
      })),
  );

  config.setModelInvocableCommandsExecutor(
    async (name: string, args: string = '') => {
      const commands = commandService.getModelInvocableCommands();
      const cmd = commands.find(
        (candidate) =>
          candidate.name === name &&
          isCommandAllowedByPolicy(candidate, executionPolicy),
      );
      if (!cmd?.action) return null;
      const minimalContext = {
        executionMode,
        invocation: {
          raw: args ? `/${name} ${args}` : `/${name}`,
          name,
          args,
        },
        services: { config, settings, logger: null },
        ...(executionPolicy ? { executionPolicy } : {}),
      } as unknown as CommandContext;
      const result = await cmd.action(minimalContext, args);
      if (!result || result.type !== 'submit_prompt') return null;
      const hookSignal = new AbortController().signal;
      const hookResult = await fireUserPromptExpansionHook(
        config,
        name,
        args,
        result.content,
        hookSignal,
      );
      if (hookResult.blockedResult) {
        return hookResult.blockedResult.type === 'message'
          ? { error: hookResult.blockedResult.content }
          : null;
      }
      const content = hookResult.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content
          .map((p) =>
            typeof p === 'string' ? p : ((p as { text?: string }).text ?? ''),
          )
          .join('');
      }
      return null;
    },
  );

  const skillManager =
    typeof config.getSkillManager === 'function'
      ? config.getSkillManager()
      : null;
  await skillManager?.notifyConfigChanged();
}

/**
 * Processes a slash command in a non-interactive environment.
 *
 * @param rawQuery The raw query string (should start with '/')
 * @param abortController Controller to cancel the operation
 * @param config The configuration object
 * @param settings The loaded settings
 * @param admitPrompt Runs UserPromptSubmit on `rawQuery` once, before a custom
 *   file command or skill (stacked skills included) can expand it. When it
 *   returns false nothing runs, and `rawQuery` comes back unexpanded as the
 *   prompt to submit, for the caller's send to block.
 * @returns A Promise that resolves to a `NonInteractiveSlashCommandResult` describing
 *   the outcome of the command execution.
 */
/**
 * Session-scoped callbacks a caller can expose to the commands it runs.
 * Only the ACP host supplies these: it keeps one long-lived session object
 * across `/clear`, so commands that switch sessions have to be able to tell
 * it to re-attach.
 */
export interface NonInteractiveSlashCommandSessionHooks {
  beforeNonSkillAction?: () => void;
  /** @see CommandContext['session']['startNewSession'] */
  startNewSession?: (sessionId: string) => void;
  confirmAction?: CommandContext['confirmAction'];
  setReasoningEffort?: CommandContext['session']['setReasoningEffort'];
  recordModelChange?: CommandContext['session']['recordModelChange'];
}

export const handleSlashCommand = async (
  rawQuery: string,
  abortController: AbortController,
  config: Config,
  settings: LoadedSettings,
  sessionHooks?: NonInteractiveSlashCommandSessionHooks,
  executionPolicy?: NonInteractiveSlashCommandPolicy,
  modCommands?: ICommandLoader,
  admitPrompt?: () => Promise<boolean>,
): Promise<NonInteractiveSlashCommandResult> => {
  const trimmed = rawQuery.trim();
  if (!trimmed.startsWith('/')) {
    return { type: 'no_command' };
  }

  const sshWorkspace = Boolean(config.getExecutionEnvironment?.());
  if (sshWorkspace) executionPolicy = SSH_SLASH_COMMAND_POLICY;

  const isAcpMode = config.getExperimentalZedIntegration();
  const isInteractive = config.isInteractive();

  const executionMode: ExecutionMode = isAcpMode
    ? 'acp'
    : isInteractive
      ? 'interactive'
      : 'non_interactive';

  // Actions that need `admitPrompt` first, identified by the loader that
  // produced them: `CommandService` copies command objects, but keeps the
  // action, and workflows and Mods share the kind and source of file commands.
  const admittedActions = new WeakSet<NonNullable<SlashCommand['action']>>();
  const admitFrom = (loader: ICommandLoader): ICommandLoader =>
    admitPrompt
      ? {
          loadCommands: async (signal) => {
            const commands = await loader.loadCommands(signal);
            for (const command of commands) {
              if (command.action) admittedActions.add(command.action);
            }
            return commands;
          },
        }
      : loader;
  const isAdmitted = async (commands: readonly SlashCommand[]) =>
    !admitPrompt ||
    !commands.some(
      (command) => command.action && admittedActions.has(command.action),
    ) ||
    (await admitPrompt());

  // Load all commands to check if the command exists but is not allowed
  const allLoaders = sshWorkspace
    ? [new BuiltinCommandLoader(config)]
    : [
        new McpPromptLoader(config),
        new BuiltinCommandLoader(config),
        admitFrom(new BundledSkillLoader(config)),
        admitFrom(new SkillCommandLoader(config)),
        new SavedWorkflowLoader(config),
        admitFrom(new FileCommandLoader(config)),
        ...(modCommands ? [modCommands] : []),
      ];

  // Build the disabled-command set (case-insensitive).
  const disabledSlashCommandsRaw = config.getDisabledSlashCommands();
  const disabledNameSet = new Set<string>();
  for (const name of disabledSlashCommandsRaw) {
    const trimmed = name.trim();
    if (trimmed) disabledNameSet.add(trimmed.toLowerCase());
  }
  // The same matcher the gate below uses (`CommandService.create` filters with
  // it), so this surface can neither report a command as blocked when it isn't
  // nor stay silent when it is: a skill command's registry name carries the
  // extension prefix while an existing `slashCommands.disabled` entry may hold
  // the bare authored name.
  const isDisabled = (
    cmd: Pick<SlashCommand, 'name' | 'altNames' | 'skillDetail'>,
  ) => commandRestrictionNames(cmd).some((name) => disabledNameSet.has(name));

  // Load the full command set (unfiltered by the denylist) so that the
  // fallback existence check below can distinguish a disabled command from a
  // truly unknown one. Without this, a disabled command would fall through to
  // `no_command` and be forwarded to the model as plain prompt text.
  const allCommandService = await CommandService.create(
    allLoaders,
    abortController.signal,
  );
  const commandService =
    disabledNameSet.size > 0
      ? await CommandService.create(
          allLoaders,
          abortController.signal,
          disabledNameSet,
        )
      : allCommandService;
  await registerModelInvocableCommands(
    commandService,
    config,
    executionMode,
    settings,
    executionPolicy,
  );
  const allCommands = allCommandService.getCommands();
  const filteredCommands = commandService
    .getCommandsForMode(executionMode)
    .filter(
      (cmd) =>
        !isDisabled(cmd) && isCommandAllowedByPolicy(cmd, executionPolicy),
    );

  // First, try to parse with filtered commands
  const { commandToExecute, args } = parseSlashCommand(
    rawQuery,
    filteredCommands,
  );

  // Handle stacked skill invocations (e.g. /feat-dev /e2e-testing implement X)
  const stackedResult = parseStackedSlashCommands(rawQuery, filteredCommands);
  if (stackedResult.skills.length >= 2) {
    if (!(await isAdmitted(stackedResult.skills))) {
      return { type: 'submit_prompt', content: [{ text: rawQuery }] };
    }
    const combinedContent: PartListUnion[] = [];
    let firstModelOverride: string | undefined;
    let refreshContextFilesOnWrite = false;
    const onCompleteCallbacks: Array<() => Promise<void>> = [];
    const successfulSkillCommands: SlashCommand[] = [];

    for (const skill of stackedResult.skills) {
      if (!skill.action) continue;
      const skillContext = {
        executionMode,
        ...(executionPolicy ? { executionPolicy } : {}),
        invocation: {
          raw: `/${skill.name}`,
          name: skill.name,
          args: '',
        },
        services: { config, settings, logger: null },
      } as unknown as CommandContext;

      const skillResult = await skill.action(skillContext, '');
      if (skillResult?.type === 'submit_prompt') {
        combinedContent.push(skillResult.content);
        firstModelOverride ??= skillResult.modelOverride;
        refreshContextFilesOnWrite ||= Boolean(
          skillResult.refreshContextFilesOnWrite,
        );
        if (skillResult.onComplete) {
          onCompleteCallbacks.push(skillResult.onComplete);
        }
      }

      const succeeded = skillResult?.type === 'submit_prompt';
      recordSkillInvocation(config, {
        skillName: getSkillCommandName(skill),
        success: succeeded,
      });
      if (succeeded) {
        successfulSkillCommands.push(skill);
      }
    }

    if (stackedResult.remainingText) {
      combinedContent.push([{ text: stackedResult.remainingText }]);
    }

    const mergedContent: PartListUnion = combinedContent.flat();

    const hookResult = await fireUserPromptExpansionHook(
      config,
      stackedResult.skills.map((s) => s.name).join(' '),
      stackedResult.remainingText,
      mergedContent,
      abortController.signal,
    );
    if (hookResult.blockedResult) {
      return hookResult.blockedResult;
    }
    for (const skill of successfulSkillCommands) {
      void recordAutoSkillCommandUsage(config, skill);
    }

    return {
      type: 'submit_prompt',
      content: hookResult.content,
      ...(successfulSkillCommands.length && {
        skillActivation: { trigger: 'manual' as const },
      }),
      ...(firstModelOverride ? { modelOverride: firstModelOverride } : {}),
      ...(refreshContextFilesOnWrite
        ? { refreshContextFilesOnWrite: true }
        : {}),
      ...(onCompleteCallbacks.length
        ? {
            onComplete: async () => {
              for (const cb of onCompleteCallbacks) await cb();
            },
          }
        : {}),
      ...(stackedResult.exceededMax
        ? {
            stackedSkillOverflow: `Only the first ${MAX_STACKED_SKILLS} skills were loaded. Additional /skill tokens were treated as prompt text.`,
          }
        : {}),
    };
  }

  if (!commandToExecute) {
    // Check if this is a known command that's just not allowed
    const { commandToExecute: knownCommand } = parseSlashCommand(
      rawQuery,
      allCommands,
    );

    if (knownCommand) {
      // Derive the token the user actually typed (e.g. "about" when the
      // primary name is "status") to surface a helpful error message.
      const typedToken =
        rawQuery.trim().substring(1).trim().split(/\s+/)[0] ??
        knownCommand.name;
      if (isDisabled(knownCommand)) {
        return {
          type: 'unsupported',
          reason: t(
            'The command "/{{command}}" is disabled by the current configuration.',
            { command: typedToken },
          ),
          originalType: 'filtered_command',
        };
      }
      if (!isCommandAllowedByPolicy(knownCommand, executionPolicy)) {
        return {
          type: 'unsupported',
          reason: t('The command "/{{command}}" is not available here.', {
            command: typedToken,
          }),
          originalType: 'unsupported_action',
        };
      }
      // Command exists but is not allowed in this mode
      return {
        type: 'unsupported',
        reason: t('The command "/{{command}}" is not supported in this mode.', {
          command: typedToken,
        }),
        originalType: 'filtered_command',
      };
    }

    return { type: 'no_command' };
  }

  if (!commandToExecute.action) {
    return { type: 'no_command' };
  }

  const resolvedCommand: ResolvedSlashCommandInfo = {
    name: commandToExecute.name,
    kind: commandToExecute.kind,
  };

  // Not used by custom commands but may be in the future.
  const sessionStats: SessionStatsState = {
    sessionId: config?.getSessionId(),
    sessionStartTime: new Date(),
    metrics: config
      ? uiTelemetryService.getMetricsForSession(config.getSessionId())
      : uiTelemetryService.getMetrics(),
    lastPromptTokenCount: 0,
    promptCount: 1,
    userPromptCount: 1,
  };

  const logger = new Logger(config?.getSessionId() || '', config?.storage);

  const outputHistoryItems: HistoryItemWithoutId[] = [];
  const ui = createNonInteractiveUI();
  ui.addItem = (item) => {
    outputHistoryItems.push(item);
    return 0;
  };

  const context: CommandContext = {
    executionMode,
    ...(executionPolicy ? { executionPolicy } : {}),
    abortSignal:
      commandToExecute.name === 'advisor' ||
      (commandToExecute.kind === CommandKind.BUILT_IN &&
        ['memory', 'compress', 'summarize'].includes(commandToExecute.name))
        ? abortController.signal
        : undefined,
    ...(sessionHooks?.confirmAction
      ? { confirmAction: sessionHooks.confirmAction }
      : {}),
    services: {
      config,
      settings,
      logger,
    },
    ui,
    session: {
      stats: sessionStats,
      sessionShellAllowlist: new Set(),
      ...(sessionHooks?.recordModelChange
        ? { recordModelChange: sessionHooks.recordModelChange }
        : {}),
      ...(sessionHooks?.setReasoningEffort
        ? { setReasoningEffort: sessionHooks.setReasoningEffort }
        : {}),
      ...(sessionHooks?.startNewSession
        ? { startNewSession: sessionHooks.startNewSession }
        : {}),
    },
    invocation: {
      raw: trimmed,
      name: commandToExecute.name,
      args,
    },
  };

  const isSkillCommand = commandToExecute.kind === CommandKind.SKILL;
  if (!isSkillCommand) sessionHooks?.beforeNonSkillAction?.();
  let skillInvocationRecorded = false;
  const recordSkillCommandInvocation = (success: boolean) => {
    if (!isSkillCommand || skillInvocationRecorded) {
      return;
    }
    recordSkillInvocation(config, {
      skillName: getSkillCommandName(commandToExecute),
      success,
    });
    skillInvocationRecorded = true;
  };

  if (!(await isAdmitted([commandToExecute]))) {
    return {
      type: 'submit_prompt',
      content: [{ text: rawQuery }],
      resolvedCommand,
    };
  }

  let result: SlashCommandActionReturn | void;
  try {
    result = await commandToExecute.action(context, args);
  } catch (error) {
    recordSkillCommandInvocation(false);
    throw error;
  }

  if (!result) {
    if (abortController.signal.aborted) {
      const cancellation = new Error('Operation cancelled.');
      cancellation.name = 'AbortError';
      throw cancellation;
    }
    // Command executed but returned no result (e.g., void return)
    return {
      type: 'message',
      messageType: 'info',
      content: 'Command executed successfully.',
      resolvedCommand,
    };
  }

  if (result.type === 'submit_prompt') {
    let hookResult: Awaited<ReturnType<typeof fireUserPromptExpansionHook>>;
    try {
      hookResult = await fireUserPromptExpansionHook(
        config,
        commandToExecute.name,
        args,
        result.content,
        abortController.signal,
      );
    } catch (error) {
      recordSkillCommandInvocation(false);
      throw error;
    }
    if (hookResult.blockedResult) {
      recordSkillCommandInvocation(false);
      return { ...hookResult.blockedResult, resolvedCommand };
    }
    recordSkillCommandInvocation(true);
    void recordAutoSkillCommandUsage(config, commandToExecute);
    const activation = skillInvocation(
      commandToExecute,
      trimmed,
    )?.skillActivation;
    return {
      ...(activation && { skillActivation: activation }),
      ...handleCommandResult(
        { ...result, content: hookResult.content },
        outputHistoryItems,
      ),
      resolvedCommand,
    };
  }

  // Handle different result types
  return {
    ...handleCommandResult(result, outputHistoryItems),
    resolvedCommand,
  };
};

/**
 * Retrieves all available slash commands for the given execution mode.
 *
 * @param config The configuration object
 * @param abortSignal Signal to cancel the loading process
 * @param mode The execution mode to filter commands for. Defaults to 'acp'.
 * @returns A Promise that resolves to an array of SlashCommand objects
 */
export const getAvailableCommands = async (
  config: Config,
  abortSignal: AbortSignal,
  mode: ExecutionMode = 'acp',
  settings?: LoadedSettings,
  executionPolicy?: NonInteractiveSlashCommandPolicy,
  modCommands?: ICommandLoader,
): Promise<SlashCommand[]> => {
  try {
    const sshWorkspace = Boolean(config.getExecutionEnvironment?.());
    if (sshWorkspace) executionPolicy = SSH_SLASH_COMMAND_POLICY;
    const loaders = sshWorkspace
      ? [new BuiltinCommandLoader(config)]
      : [
          new McpPromptLoader(config),
          new BuiltinCommandLoader(config),
          new BundledSkillLoader(config),
          new SkillCommandLoader(config),
          new SavedWorkflowLoader(config),
          new FileCommandLoader(config),
          ...(modCommands ? [modCommands] : []),
        ];

    const disabledSlashCommands = config.getDisabledSlashCommands();
    const commandService = await CommandService.create(
      loaders,
      abortSignal,
      disabledSlashCommands.length > 0
        ? new Set(disabledSlashCommands)
        : undefined,
    );
    await registerModelInvocableCommands(
      commandService,
      config,
      mode,
      settings,
      executionPolicy,
    );
    return commandService
      .getCommandsForMode(mode)
      .filter((command) =>
        isCommandAllowedByPolicy(command, executionPolicy),
      ) as SlashCommand[];
  } catch (error) {
    // Handle errors gracefully - log and return empty array
    debugLogger.error('Error loading available commands:', error);
    return [];
  }
};
