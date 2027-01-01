import type { CommandInfo } from '../adapters/types';
import {
  isHiddenCommand,
  type SlashCommandVisibility,
} from '../utils/commandDisplay';

export function mergeCommands(
  visibility: SlashCommandVisibility,
  ...groups: CommandInfo[][]
): CommandInfo[] {
  const byName = new Map<string, CommandInfo>();
  for (const group of groups) {
    for (const command of group) {
      // A hidden built-in must not overwrite a same-named skill.
      if (isHiddenCommand(command, visibility)) continue;
      const existing = byName.get(command.name);
      if (existing) {
        byName.set(command.name, {
          ...existing,
          ...command,
          ...(command.source && command.source !== existing.source
            ? { displayCategory: command.displayCategory }
            : {}),
          description: command.description || existing.description,
          argumentHint: command.argumentHint ?? existing.argumentHint,
          autoSubmit: command.autoSubmit ?? existing.autoSubmit,
          subcommands: command.subcommands ?? existing.subcommands,
        });
      } else {
        byName.set(command.name, command);
      }
    }
  }
  return [...byName.values()];
}
