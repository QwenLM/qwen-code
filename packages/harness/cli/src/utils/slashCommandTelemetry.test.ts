/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import {
  getSlashCommandActionType,
  getSlashCommandScope,
} from './slashCommandTelemetry.js';

function command(
  kind: CommandKind,
  overrides: Partial<SlashCommand> = {},
): SlashCommand {
  return {
    name: 'test',
    description: 'test',
    kind,
    ...overrides,
  };
}

describe('slash command telemetry normalization', () => {
  it.each([
    [CommandKind.BUILT_IN, {}, 'bundled'],
    [CommandKind.MCP_PROMPT, {}, 'mcp'],
    [CommandKind.PLUGIN, {}, 'plugin'],
    [CommandKind.DYNAMIC, {}, 'config-service'],
    [CommandKind.WORKFLOW, { source: 'project' }, 'project'],
    [CommandKind.SKILL, { source: 'user' }, 'user'],
    [CommandKind.SKILL, { pluginName: 'plugin-a' }, 'plugin'],
  ])('normalizes %s ownership scope', (kind, overrides, expected) => {
    expect(
      getSlashCommandScope(command(kind, overrides as Partial<SlashCommand>)),
    ).toBe(expected);
  });

  it.each([
    ['submit_prompt', CommandKind.SKILL, 'prompt'],
    ['tool', CommandKind.SKILL, 'fork'],
    ['local_command_result', CommandKind.SKILL, 'fork'],
    ['local_command_result', CommandKind.BUILT_IN, 'local'],
    ['confirm_action', CommandKind.BUILT_IN, 'confirmation'],
    ['dialog', CommandKind.BUILT_IN, 'ui'],
  ])('normalizes %s from %s as %s', (resultKind, kind, expected) => {
    expect(getSlashCommandActionType(resultKind, kind)).toBe(expected);
  });
});
