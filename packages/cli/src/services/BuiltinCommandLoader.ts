/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ICommandLoader } from './types.js';
import type { SlashCommand } from '../ui/commands/types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { aboutCommand } from '../ui/commands/aboutCommand.js';
import { advisorCommand } from '../ui/commands/advisor-command.js';
import { artifactsCommand } from '../ui/commands/artifacts-command.js';
import { tasksCommand } from '../ui/commands/tasksCommand.js';
import { workflowsCommand } from '../ui/commands/workflowsCommand.js';
import { agentsCommand } from '../ui/commands/agentsCommand.js';
import { arenaCommand } from '../ui/commands/arenaCommand.js';
import { approvalModeCommand } from '../ui/commands/approvalModeCommand.js';
import {
  logoutCommand,
  upgradeCommand,
} from '../ui/commands/subscription-commands.js';
import { authCommand } from '../ui/commands/authCommand.js';
import { branchCommand } from '../ui/commands/branchCommand.js';
import { peersCommand } from '../ui/commands/peers-command.js';
import { btwCommand } from '../ui/commands/btwCommand.js';
import { bugCommand } from '../ui/commands/bugCommand.js';
import { cdCommand } from '../ui/commands/cdCommand.js';
import { clearCommand } from '../ui/commands/clearCommand.js';
import { commitCommand } from '../ui/commands/commit-command.js';
import { configCommand } from '../ui/commands/config-command.js';
import { deleteCommand } from '../ui/commands/deleteCommand.js';
import { compressCommand } from '../ui/commands/compressCommand.js';
import { compressFastCommand } from '../ui/commands/compressFastCommand.js';
import { contextCommand } from '../ui/commands/contextCommand.js';
import { contextWindowCommand } from '../ui/commands/context-window-command.js';
import { curatorCommand } from '../ui/commands/curator-command.js';
import { copyCommand } from '../ui/commands/copyCommand.js';
import { docsCommand } from '../ui/commands/docsCommand.js';
import { doctorCommand } from '../ui/commands/doctorCommand.js';
import { diffCommand } from '../ui/commands/diffCommand.js';
import { directoryCommand } from '../ui/commands/directoryCommand.js';
import { editorCommand } from '../ui/commands/editorCommand.js';
import { effortCommand } from '../ui/commands/effort-command.js';
import { exportCommand } from '../ui/commands/exportCommand.js';
import { forkCommand } from '../ui/commands/forkCommand.js';
import { extensionsCommand } from '../ui/commands/extensionsCommand.js';
import { goalCommand } from '../ui/commands/goalCommand.js';
import { helpCommand } from '../ui/commands/helpCommand.js';
import { historyCommand } from '../ui/commands/historyCommand.js';
import { hooksCommand } from '../ui/commands/hooksCommand.js';
import { ideCommand } from '../ui/commands/ideCommand.js';
import { importConfigCommand } from '../ui/commands/importConfigCommand.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { initCommand } from '../ui/commands/initCommand.js';
import { languageCommand } from '../ui/commands/languageCommand.js';
import { mcpCommand } from '../ui/commands/mcpCommand.js';
import { dreamCommand } from '../ui/commands/dreamCommand.js';
import { forgetCommand } from '../ui/commands/forgetCommand.js';
import { memoryCommand } from '../ui/commands/memoryCommand.js';
import { modelCommand } from '../ui/commands/modelCommand.js';
import { outputStyleCommand } from '../ui/commands/output-style-command.js';
import { rememberCommand } from '../ui/commands/rememberCommand.js';
import { planCommand } from '../ui/commands/planCommand.js';
import { permissionsCommand } from '../ui/commands/permissionsCommand.js';
import { prCommand } from '../ui/commands/pr-command.js';
import { trustCommand } from '../ui/commands/trustCommand.js';
import { quitCommand } from '../ui/commands/quitCommand.js';
import { recapCommand } from '../ui/commands/recapCommand.js';
import { reloadPluginsCommand } from '../ui/commands/reload-plugins-command.js';
import { renameCommand } from '../ui/commands/renameCommand.js';
import { restoreCommand } from '../ui/commands/restoreCommand.js';
import { resumeCommand } from '../ui/commands/resumeCommand.js';
import { rewindCommand } from '../ui/commands/rewindCommand.js';
import { settingsCommand } from '../ui/commands/settingsCommand.js';
import { skillsCommand } from '../ui/commands/skillsCommand.js';
import { statsCommand } from '../ui/commands/statsCommand.js';
import { swarmCommand } from '../ui/commands/swarm-command.js';
import { summaryCommand } from '../ui/commands/summaryCommand.js';
import { terminalSetupCommand } from '../ui/commands/terminalSetupCommand.js';
import { themeCommand } from '../ui/commands/themeCommand.js';
import { toolsCommand } from '../ui/commands/toolsCommand.js';
import { vimCommand } from '../ui/commands/vimCommand.js';
import { voiceCommand } from '../ui/commands/voice-command.js';
import { setupGithubCommand } from '../ui/commands/setupGithubCommand.js';
import { insightCommand } from '../ui/commands/insightCommand.js';
import { learnCommand } from '../ui/commands/learn-command.js';
import { statuslineCommand } from '../ui/commands/statuslineCommand.js';
import { lspCommand } from '../ui/commands/lspCommand.js';
import { updateCommand } from '../ui/commands/update-command.js';

const builtinDebugLogger = createDebugLogger('BUILTIN_COMMAND_LOADER');

/**
 * Loads the core, hard-coded slash commands that are an integral part
 * of the Qwen Code application.
 */
export class BuiltinCommandLoader implements ICommandLoader {
  constructor(private config: Config | null) {}

  /**
   * Gathers all raw built-in command definitions, injects dependencies where
   * needed (e.g., config) and filters out any that are not available.
   *
   * @param _signal An AbortSignal (unused for this synchronous loader).
   * @returns A promise that resolves to an array of `SlashCommand` objects.
   */
  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    // Load ideCommand separately with error handling so that a failure
    // (e.g., platform-specific process detection on Windows) does not
    // prevent ALL built-in commands from loading.
    let resolvedIdeCommand: SlashCommand | null = null;
    try {
      // `/ide` is interactive-only, and building it walks the process tree
      // with one `ps` per ancestor; headless and ACP runs would filter it out
      // after paying for that on the way to their first request. This saves
      // nothing when `ideMode` is on — `connectIdeForStartup` performs the
      // same walk earlier, on the awaited startup path.
      if (
        !this.config?.getExecutionEnvironment?.() &&
        this.config?.isInteractive?.() !== false
      ) {
        resolvedIdeCommand = await ideCommand(this.config ?? undefined);
      }
    } catch (error) {
      builtinDebugLogger.warn(
        'Failed to load IDE command:',
        error instanceof Error ? error.message : String(error),
      );
    }

    const allDefinitions: Array<SlashCommand | null> = [
      aboutCommand,
      advisorCommand,
      agentsCommand,
      artifactsCommand,
      tasksCommand,
      this.config?.isWorkflowsEnabled() ||
      this.config?.isWorkflowModeSupported?.()
        ? workflowsCommand
        : null,
      arenaCommand,
      approvalModeCommand,
      authCommand,
      upgradeCommand,
      logoutCommand,
      branchCommand,
      peersCommand,
      btwCommand,
      forkCommand,
      bugCommand,
      cdCommand,
      clearCommand,
      commitCommand,
      compressCommand,
      compressFastCommand,
      configCommand,
      contextCommand,
      contextWindowCommand,
      curatorCommand,
      copyCommand,
      diffCommand,
      deleteCommand,
      docsCommand,
      doctorCommand,
      directoryCommand,
      editorCommand,
      effortCommand,
      exportCommand,
      extensionsCommand,
      helpCommand,
      historyCommand,
      hooksCommand,
      resolvedIdeCommand,
      importConfigCommand,
      initCommand,
      languageCommand,
      learnCommand,
      mcpCommand,
      ...(this.config?.isManagedMemoryAvailable()
        ? [dreamCommand, forgetCommand]
        : []),
      goalCommand,
      memoryCommand,
      modelCommand,
      outputStyleCommand,
      rememberCommand,
      planCommand,
      permissionsCommand,
      prCommand,
      ...(this.config?.getFolderTrust() ? [trustCommand] : []),
      quitCommand,
      recapCommand,
      reloadPluginsCommand,
      renameCommand,
      restoreCommand(this.config),
      resumeCommand,
      rewindCommand,
      skillsCommand,
      statsCommand,
      swarmCommand,
      summaryCommand,
      themeCommand,
      toolsCommand,
      settingsCommand,
      vimCommand,
      updateCommand,
      voiceCommand,
      setupGithubCommand,
      terminalSetupCommand,
      insightCommand,
      statuslineCommand,
      ...(this.config?.isLspEnabled() ? [lspCommand] : []),
    ];

    return allDefinitions
      .filter((cmd): cmd is SlashCommand => cmd !== null)
      .map((cmd) => ({
        ...cmd,
        source: 'builtin-command' as const,
        sourceLabel: 'Built-in',
        modelInvocable: false,
        userInvocable: cmd.userInvocable ?? true,
      }));
  }
}
