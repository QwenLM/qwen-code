/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from '../ui/commands/types.js';

export const COMMAND_TELEMETRY_SCHEMA_VERSION = 2 as const;

export function getSlashCommandScope(command: SlashCommand): string {
  switch (command.kind) {
    case CommandKind.BUILT_IN:
      return 'bundled';
    case CommandKind.MCP_PROMPT:
      return 'mcp';
    case CommandKind.PLUGIN:
      return 'plugin';
    case CommandKind.DYNAMIC:
      return 'config-service';
    case CommandKind.WORKFLOW:
      return command.source ?? command.workflow?.source ?? 'unknown';
    case CommandKind.SKILL:
    case CommandKind.AGENT:
      return command.pluginName ? 'plugin' : (command.source ?? 'unknown');
    default:
      return 'unknown';
  }
}

export function getSlashCommandActionType(
  resultKind: string,
  commandKind?: CommandKind,
): string {
  switch (resultKind) {
    case 'submit_prompt':
      return 'prompt';
    case 'tool':
      return 'fork';
    case 'dialog':
    case 'custom_dialog':
    case 'fullscreen_dialog':
      return 'ui';
    case 'confirm_shell_commands':
    case 'confirm_action':
      return 'confirmation';
    case 'quit':
      return 'session';
    case 'local_command_result':
      return commandKind === CommandKind.SKILL ? 'fork' : 'local';
    case 'message':
    case 'load_history':
    case 'void':
      return 'local';
    default:
      return 'unknown';
  }
}
