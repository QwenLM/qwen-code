/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildSlashCommandMetadata,
  getSkillSlashInputName,
} from '@qwen-code/core';

/**
 * Formats a raw slash-command invocation for transcript storage and SDK replay.
 * Nested subcommands belong to the arguments. A directory-qualified Skill
 * may have spaces in its scope.
 */
export function buildSlashCommandMetadataFromRawInvocation(
  rawInvocation: string,
  isDirectorySkill?: (name: string) => boolean,
): string | null {
  const trimmed = rawInvocation.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const invocation = trimmed.slice(1);
  const commandName =
    getSkillSlashInputName(trimmed, isDirectorySkill) ??
    invocation.split(/\s/, 1)[0];
  if (!commandName) {
    return null;
  }

  const args = invocation.slice(commandName.length).trimStart() || undefined;
  return buildSlashCommandMetadata(commandName, args);
}
