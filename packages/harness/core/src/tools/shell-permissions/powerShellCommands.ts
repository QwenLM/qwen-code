/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  getCachedPowerShellParseResult,
  getAllParsedPowerShellCommands,
} from './powerShellParser.js';

/** Static pre-filter only: never launches a parser or evaluates expressions. Missing AST is unknown. */
export function getPowerShellCommands(command: string) {
  const parsed =
    getCachedPowerShellParseResult(command) ??
    getCachedPowerShellParseResult(command.trim());
  if (!parsed?.valid) return undefined;
  const commands = getAllParsedPowerShellCommands(parsed);
  const staticCommands = commands.flatMap((entry) => {
    const name = entry.canonicalName ?? entry.name;
    const args = entry.elements.slice(1).map((element) => element.staticValue);
    if (!name || args.some((arg) => arg === undefined)) return [];
    return [
      {
        name: name
          .split(/[\\/]/u)
          .at(-1)!
          .toLowerCase()
          .replace(/\.(?:exe|cmd|com|bat)$/u, ''),
        args: args as string[],
      },
    ];
  });
  const statement = parsed.statements[0];
  return {
    commands: staticCommands,
    exitCodeAttributable:
      commands.length === 1 &&
      staticCommands.length === 1 &&
      parsed.statements.length === 1 &&
      statement.statementType === 'PipelineAst' &&
      statement.commands.length === 1 &&
      !statement.nestedCommands?.length &&
      !parsed.variables.length &&
      !parsed.hasBackgroundJob &&
      !parsed.hasStopParsing &&
      !parsed.hasUsingStatements &&
      !parsed.hasScriptRequirements &&
      !statement.redirections.length &&
      !commands[0].redirections.length,
  };
}
