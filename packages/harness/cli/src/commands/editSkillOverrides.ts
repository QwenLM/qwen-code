/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import { writeToStdout, writeToStderr } from '@qwen-code/core';
import { resolveCommandSettings } from '../config/createCliSettingsService.js';
import { runTerminalCommand } from '../app-plugins/commands.js';
import {
  discoverSkillManagementIdentities,
  mergeSkillDiscoveryOptions,
  type SkillManagementDiscoveryOptions,
} from '../utils/skillManagementDiscovery.js';
import {
  editSkillOverride,
  parseSkillOverrideEdit,
  type SkillOverrideEdit,
} from '../utils/skillSettings.js';

export async function readSkillOverrideEdit(
  input: AsyncIterable<string | Uint8Array> & { isTTY?: boolean },
): Promise<SkillOverrideEdit> {
  if (input.isTTY)
    throw new Error('edit-skill-overrides requires non-TTY stdin');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > 4096)
      throw new Error('edit-skill-overrides stdin exceeds 4096 bytes');
    chunks.push(buffer);
  }
  return parseSkillOverrideEdit(
    JSON.parse(Buffer.concat(chunks).toString('utf8')),
  );
}

export function createEditSkillOverridesCommand(
  getDiscoveryOptions?: () => Promise<SkillManagementDiscoveryOptions>,
): Command {
  const command = new Command('edit-skill-overrides')
    .description('Persist one skill override in local settings.')
    .requiredOption('--json', 'Read one strict JSON edit from stdin.')
    .allowExcessArguments(false);
  command.action(async () => {
    const action = async () => {
      let exitCode = 0;
      try {
        const edit = await readSkillOverrideEdit(process.stdin);
        const settings = await resolveCommandSettings();
        const identities = await discoverSkillManagementIdentities(
          settings,
          mergeSkillDiscoveryOptions(
            await getDiscoveryOptions?.(),
            command.optsWithGlobals(),
          ),
        );
        const result = editSkillOverride(settings, edit, {
          identities,
          requireDiscovered: edit.state === 'on' || edit.state === 'name-only',
        });
        writeToStdout(`${JSON.stringify(result)}\n`);
      } catch (error) {
        writeToStderr(
          `${error instanceof Error ? error.message : String(error)}\n`,
        );
        exitCode = 1;
      }
      return { exitCode };
    };
    if (getDiscoveryOptions) {
      await runTerminalCommand(command, action, { components: 'local' });
    } else {
      const { exitCode } = await action();
      const { exitCli } = await import('../utils/exitCli.js');
      await exitCli(exitCode);
    }
  });
  return command;
}
