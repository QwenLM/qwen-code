/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { isSignalTermination } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { flatMapTextParts } from '@qwen-code/qwen-code-core/utils/partUtils.js';
import {
  checkCommandPermissions,
  escapeShellArg,
  getShellConfiguration,
  checkArgumentSafety,
} from '@qwen-code/qwen-code-core/utils/shell-utils.js';

import { executeRuntimeShell } from '@qwen-code/qwen-code-core/sandbox/runtime-shell.js';
import { shellCommandMayChangePaths } from '@qwen-code/qwen-code-core/permissions/shell-read-scope.js';

import type { CommandContext } from '../../ui/commands/types.js';
import type { IPromptProcessor, PromptPipelineContent } from './types.js';
import {
  SHELL_INJECTION_TRIGGER,
  SHORTHAND_ARGS_PLACEHOLDER,
} from './types.js';
import { extractInjections, type Injection } from './injectionParser.js';
import { themeManager } from '../../ui/themes/theme-manager.js';
import { isInjectedFilePart } from './injected-file-parts.js';

export class ConfirmationRequiredError extends Error {
  constructor(
    message: string,
    public commandsToConfirm: string[],
  ) {
    super(message);
    this.name = 'ConfirmationRequiredError';
  }
}

/**
 * Represents a single detected shell injection site in the prompt,
 * after resolution of arguments. Extends the base Injection interface.
 */
interface ResolvedShellInjection extends Injection {
  /** The command after {{args}} has been escaped and substituted. */
  resolvedCommand?: string;
}

/**
 * Handles prompt interpolation, including shell command execution (`!{...}`)
 * and context-aware argument injection (`{{args}}`).
 *
 * This processor ensures that:
 * 1. `{{args}}` outside `!{...}` are replaced with raw input.
 * 2. `{{args}}` inside `!{...}` are replaced with shell-escaped input.
 * 3. Shell commands are executed securely after argument substitution.
 * 4. Parsing correctly handles nested braces.
 */
export class ShellProcessor implements IPromptProcessor {
  constructor(private readonly commandName: string) {}

  async process(
    prompt: PromptPipelineContent,
    context: CommandContext,
  ): Promise<PromptPipelineContent> {
    const output: PromptPipelineContent = [];
    for (const part of prompt) {
      if (isInjectedFilePart(part)) {
        output.push(part);
      } else {
        output.push(
          ...(await flatMapTextParts([part], (text) =>
            this.processString(text, context),
          )),
        );
      }
    }
    return output;
  }

  private async processString(
    prompt: string,
    context: CommandContext,
  ): Promise<PromptPipelineContent> {
    const userArgsRaw = context.invocation?.args || '';

    if (!prompt.includes(SHELL_INJECTION_TRIGGER)) {
      return [
        {
          text: prompt.replaceAll(
            SHORTHAND_ARGS_PLACEHOLDER,
            () => userArgsRaw,
          ),
        },
      ];
    }

    const config = context.services.config;
    if (!config) {
      throw new Error(
        `Security configuration not loaded. Cannot verify shell command permissions for '${this.commandName}'. Aborting.`,
      );
    }
    const { sessionShellAllowlist } = context.session;

    const injections = extractInjections(
      prompt,
      SHELL_INJECTION_TRIGGER,
      this.commandName,
    );

    // If extractInjections found no closed blocks (and didn't throw), treat as raw.
    if (injections.length === 0) {
      return [
        {
          text: prompt.replaceAll(
            SHORTHAND_ARGS_PLACEHOLDER,
            () => userArgsRaw,
          ),
        },
      ];
    }

    const { shell } = getShellConfiguration();
    const userArgsEscaped = escapeShellArg(userArgsRaw, shell);

    // Check safety of the value that will be used for $ARGUMENTS (after removing outer quotes)
    let userArgsForArgumentsPlaceholder = userArgsRaw.replace(
      /^'([\s\S]*?)'$/,
      '$1',
    );
    const argumentSafety = checkArgumentSafety(userArgsForArgumentsPlaceholder);
    if (!argumentSafety.isSafe) {
      userArgsForArgumentsPlaceholder = userArgsEscaped;
    }

    const resolvedInjections: ResolvedShellInjection[] = injections.map(
      (injection) => {
        const command = injection.content;

        if (command === '') {
          return { ...injection, resolvedCommand: undefined };
        }

        // Expand only template tokens; inserted arguments stay literal.
        const resolvedCommand = command.replace(
          /\{\{args\}\}|\$ARGUMENTS/g,
          (placeholder) =>
            placeholder === SHORTHAND_ARGS_PLACEHOLDER
              ? userArgsEscaped
              : userArgsForArgumentsPlaceholder,
        );
        return { ...injection, resolvedCommand };
      },
    );

    const cwd = config.getTargetDir();
    const pm = config.getPermissionManager?.();
    const sandboxed = config.getShellExecutionSandbox?.();
    const commandsToConfirm = new Set<string>();
    let previousCommand: string | undefined;
    let shellPathsMayChange = false;
    for (const injection of resolvedInjections) {
      const command = injection.resolvedCommand;

      if (!command) continue;

      // Security check on the final, escaped command string.
      const { allAllowed, disallowedCommands, blockReason, isHardDenial } =
        await checkCommandPermissions(command, config, sessionShellAllowlist);

      if (pm && previousCommand && !shellPathsMayChange && !sandboxed) {
        shellPathsMayChange = await shellCommandMayChangePaths(
          previousCommand,
          cwd,
        );
      }
      previousCommand = command;
      const decision = isHardDenial
        ? 'deny'
        : await pm?.isCommandAllowed(command, cwd, shellPathsMayChange);
      if (decision === 'deny') {
        throw new Error(
          `${this.commandName} cannot be run. Blocked command: "${command}". Reason: ${blockReason || 'Blocked by configuration.'}`,
        );
      }

      // The permission manager accounts for context shared by the fragments.
      const allowed =
        decision === undefined
          ? allAllowed
          : decision === 'allow' || sessionShellAllowlist.has(command);
      if (allowed || config.getApprovalMode() === ApprovalMode.YOLO) {
        continue;
      }

      for (const unconfirmed of decision === undefined
        ? disallowedCommands
        : [command]) {
        commandsToConfirm.add(unconfirmed);
      }
    }

    // Handle confirmation requirements.
    if (commandsToConfirm.size > 0) {
      throw new ConfirmationRequiredError(
        'Shell command confirmation required',
        Array.from(commandsToConfirm),
      );
    }

    let processedPrompt = '';
    let lastIndex = 0;

    for (const injection of resolvedInjections) {
      // Append the text segment BEFORE the injection, substituting {{args}} with RAW input.
      const segment = prompt.substring(lastIndex, injection.startIndex);
      processedPrompt += segment.replaceAll(
        SHORTHAND_ARGS_PLACEHOLDER,
        () => userArgsRaw,
      );

      // Execute the resolved command (which already has ESCAPED input).
      if (injection.resolvedCommand) {
        const activeTheme = themeManager.getActiveTheme();
        const shellExecutionConfig = {
          ...config.getShellExecutionConfig(),
          defaultFg: activeTheme.colors.Foreground,
          defaultBg: activeTheme.colors.Background,
        };
        const { result } = await executeRuntimeShell(
          config,
          injection.resolvedCommand,
          cwd,
          () => {},
          new AbortController().signal,
          config.getShouldUseNodePtyShell(),
          shellExecutionConfig,
        );

        const executionResult = await result;

        // Handle Spawn Errors
        if (executionResult.error && !executionResult.aborted) {
          throw new Error(
            `Failed to start shell command in '${this.commandName}': ${executionResult.error.message}. Command: ${injection.resolvedCommand}`,
          );
        }

        // Append the output, making stderr explicit for the model.
        processedPrompt += executionResult.output;

        // Append a status message if the command did not succeed.
        if (executionResult.aborted) {
          processedPrompt += `\n[Shell command '${injection.resolvedCommand}' aborted]`;
        } else if (
          executionResult.exitCode !== 0 &&
          executionResult.exitCode !== null
        ) {
          processedPrompt += `\n[Shell command '${injection.resolvedCommand}' exited with code ${executionResult.exitCode}]`;
        } else if (isSignalTermination(executionResult.signal)) {
          processedPrompt += `\n[Shell command '${injection.resolvedCommand}' terminated by signal ${executionResult.signal}]`;
        }
      }

      lastIndex = injection.endIndex;
    }

    // Append the remaining text AFTER the last injection, substituting {{args}} with RAW input.
    const finalSegment = prompt.substring(lastIndex);
    processedPrompt += finalSegment.replaceAll(
      SHORTHAND_ARGS_PLACEHOLDER,
      () => userArgsRaw,
    );

    return [{ text: processedPrompt }];
  }
}
