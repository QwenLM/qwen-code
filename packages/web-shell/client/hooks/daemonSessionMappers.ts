import type { CommandInfo } from '../adapters/types';

export function mergeCommands(...groups: CommandInfo[][]): CommandInfo[] {
  const byName = new Map<string, CommandInfo>();
  for (const group of groups) {
    for (const command of group) {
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
