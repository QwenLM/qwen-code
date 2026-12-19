/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import { SettingScope } from '../../config/settings.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import type { ManagedHook } from '../../config/hook-management.js';
import {
  removableHookIdentifier,
  safeUniqueNameForRemoval,
} from '../../config/hook-management.js';
import { resolveHookTarget } from '../../config/hook-key.js';
import {
  commandArgument,
  hookToJson,
  isHookDisabled,
  listManagedHooks,
  sanitizeText,
  scopeLabel,
  stateLabel,
  terminalSafeJson,
} from './common.js';

export interface DoctorArgs {
  json?: boolean;
}

function findings(hooks: readonly ManagedHook[]): ManagedHook[] {
  return hooks.filter((hook) => hook.health.status !== 'ok');
}

/** A persisted per-hook switch, not a claim of live runtime enforcement. */
function disableSuggestion(
  hook: ManagedHook,
  hooks: readonly ManagedHook[],
): string | null {
  let target = commandArgument(hook.key);
  if (
    target === null &&
    typeof hook.name === 'string' &&
    hook.name.length > 0 &&
    !hook.name.startsWith('-')
  ) {
    // `qwen hooks disable` resolves its target over ALL scopes (its --scope
    // only chooses the write file), so a name that is unique within this
    // hook's scope could still prefix-match or collide elsewhere. Validate the
    // name against the same full pool handleDisable uses, and only suggest it
    // when it resolves back to this exact hook.
    const resolved = resolveHookTarget(hooks, hook.name);
    if (resolved.ok && resolved.hook.key === hook.key) {
      target = commandArgument(hook.name);
    }
  }
  return target === null ? null : `qwen hooks disable ${target}`;
}

function removalSuggestion(
  hook: ManagedHook,
  hooks: readonly ManagedHook[],
): string | null {
  if (
    hook.scope !== SettingScope.User &&
    hook.scope !== SettingScope.Workspace
  ) {
    return null;
  }
  let identifier = removableHookIdentifier(hooks, hook);
  let target = identifier === null ? null : commandArgument(identifier);
  if (target === null) {
    identifier = safeUniqueNameForRemoval(hooks, hook);
    target = identifier === null ? null : commandArgument(identifier);
  }
  return target === null
    ? null
    : `qwen hooks remove ${target} --scope ${scopeLabel(hook.scope)}`;
}

export function handleDoctor(argv: DoctorArgs): void {
  const { hooks, candidates, disableAllHooks, trusted } = listManagedHooks();
  const found = findings(hooks);
  const broken = found.filter((hook) => hook.health.status === 'broken');
  const warning = found.filter((hook) => hook.health.status === 'warning');

  if (argv.json) {
    if (!trusted) {
      writeStderrLine(
        'Workspace is untrusted: its hooks are listed but do not run.',
      );
    }
    writeStdoutLine(
      terminalSafeJson({
        total: hooks.length,
        broken: broken.length,
        warning: warning.length,
        disableAllHooks,
        findings: found.map((hook) => ({
          ...hookToJson(hook, disableAllHooks, trusted),
          disableCommand:
            hook.health.status === 'broken' &&
            !isHookDisabled(hook, disableAllHooks, trusted)
              ? disableSuggestion(hook, hooks)
              : null,
          removeCommand:
            hook.health.status === 'broken'
              ? removalSuggestion(hook, candidates)
              : null,
        })),
      }),
    );
    return;
  }

  writeStdoutLine(
    `Hooks: ${hooks.length} configured, ${broken.length} broken, ${warning.length} warning(s).`,
  );
  if (disableAllHooks) {
    writeStdoutLine('All hooks are disabled by disableAllHooks.');
  }
  if (!trusted) {
    writeStdoutLine(
      'Workspace is untrusted: its hooks are listed but do not run.',
    );
  }
  if (found.length === 0) {
    writeStdoutLine('No problems found.');
    return;
  }
  for (const hook of found) {
    writeStdoutLine(
      `[${hook.health.status}] ${commandArgument(hook.key) ?? '[key cannot be safely pasted; use --json]'}  ${scopeLabel(hook.scope)} · ${hook.eventName} · ${stateLabel(hook, disableAllHooks, trusted)}`,
    );
    writeStdoutLine(`  ${sanitizeText(hook.health.message ?? '')}`);
    if (hook.health.status === 'broken') {
      const removal = removalSuggestion(hook, candidates);
      if (removal !== null) writeStdoutLine(`  Remove: ${removal}`);
      if (!isHookDisabled(hook, disableAllHooks, trusted)) {
        const suggestion = disableSuggestion(hook, hooks);
        writeStdoutLine(
          suggestion === null
            ? '  This key cannot be represented by a safe pasteable command here. Edit or remove this hook from settings.json instead.'
            : `  disable: ${suggestion}`,
        );
      }
    }
  }
  if (broken.some((hook) => !isHookDisabled(hook, disableAllHooks, trusted))) {
    writeStdoutLine('Disable every broken hook: qwen hooks disable --broken');
    writeStdoutLine(
      'Per-hook switches are persisted; this command does not claim live enforcement in an already running session. Definition removal and normal reload/restart remain available, subject to project approval.',
    );
  }
}

export const doctorCommand: CommandModule<unknown, DoctorArgs> = {
  command: 'doctor',
  describe: 'Report hook health problems and how to disable them',
  builder: (yargs: Argv) =>
    yargs.option('json', {
      type: 'boolean',
      describe: 'Output the report as one JSON object',
      default: false,
    }),
  // The report is the deliverable: findings must not fail a pipeline.
  handler: (argv) => {
    handleDoctor(argv);
  },
};
