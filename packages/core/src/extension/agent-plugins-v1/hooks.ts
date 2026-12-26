/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import {
  HookEventName,
  HookType,
  SessionStartSource,
} from '../../hooks/types.js';
import type {
  CommandHookConfig,
  HookConfig,
  HookDefinition,
  HookInput,
  PostToolUseFailureInput,
  SessionStartInput,
} from '../../hooks/types.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { expandPluginVariables, normalizeCommand } from './mcp.js';
import { resolveContainedExistingPath } from './paths.js';

const logger = createDebugLogger('AGENT_PLUGINS_V1');
const events = [
  HookEventName.SessionStart,
  HookEventName.UserPromptSubmit,
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.Stop,
] as const;

const hookFile = z.strictObject({
  $schema: z.literal(
    'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json',
  ),
  hooks: z.record(z.string(), z.unknown()),
});
const handler = z.strictObject({
  command: z
    .string()
    .min(1)
    .refine((token) => token.startsWith('./') || !/\s/.test(token)),
  args: z.array(z.string()).default([]),
  extensions: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .optional(),
});

// Only the portable loader can opt a command into the draft wire protocol.
const portable = Symbol('agent-plugins-1.1.0');
type PortableHook = CommandHookConfig & {
  args: string[];
  [portable]: { root: string; data: string };
};

export function isPortableHook(config: HookConfig): config is PortableHook {
  return portable in config;
}

/**
 * Re-attaches the portable marker onto a structural copy of `source`.
 * `structuredClone` drops symbol-keyed properties, so a snapshot copy would
 * otherwise lose the plugin root/data that `commandInvocation()` needs.
 */
export function copyPortableHookMarker(
  source: HookConfig,
  target: HookConfig,
): void {
  if (!isPortableHook(source)) return;
  (target as PortableHook)[portable] = { ...source[portable] };
}

function executable(command: string, root: string): string {
  const normalized = normalizeCommand(command, root);
  if (!path.isAbsolute(normalized)) return normalized;
  const resolved = resolveContainedExistingPath(root, normalized);
  if (!fs.statSync(resolved).isFile()) throw new Error('Expected a file');
  return resolved;
}

export function loadAgentPluginHooks(
  pluginRoot: string,
  data: string,
  name: string,
): Partial<Record<HookEventName, HookDefinition[]>> | undefined {
  const definitions: Partial<Record<HookEventName, HookDefinition[]>> = {};
  try {
    const root = fs.realpathSync.native(pluginRoot);
    const file = resolveContainedExistingPath(
      root,
      path.join(root, 'hooks.json'),
    );
    if (!fs.statSync(file).isFile()) throw new Error('Expected a file');
    const { hooks } = hookFile.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    for (const [key, entries] of Object.entries(hooks)) {
      const event = events.find((candidate) => candidate === key);
      if (!event || !Array.isArray(entries) || !entries.length) {
        logger.warn(`Skipping invalid hook event "${key}" in ${name}`);
        continue;
      }
      const commands: PortableHook[] = [];
      for (const [index, entry] of entries.entries()) {
        try {
          const { command, args } = handler.parse(entry);
          executable(command, root);
          commands.push({
            type: HookType.Command,
            name: `${name}:${event}:${index + 1}`,
            command,
            args,
            [portable]: { root, data },
          });
        } catch {
          logger.warn(
            `Skipping invalid ${event} handler #${index + 1} in ${name}`,
          );
        }
      }
      if (!commands.length) continue;
      definitions[event] = [{ hooks: commands }];
      if (event === HookEventName.PostToolUse) {
        definitions[HookEventName.PostToolUseFailure] = definitions[event];
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`Disabling invalid hooks.json in ${name}`);
    }
  }
  return Object.keys(definitions).length ? definitions : undefined;
}

export function portableHookApplies(input: HookInput): boolean {
  switch (input.hook_event_name) {
    case HookEventName.SessionStart: {
      const { source } = input as SessionStartInput;
      return (
        !input.agent_id &&
        source !== SessionStartSource.Resume &&
        source !== SessionStartSource.Compact
      );
    }
    case HookEventName.Stop:
      return !input.agent_id;
    case HookEventName.PostToolUseFailure:
      return !(input as PostToolUseFailureInput).is_interrupt;
    default:
      return true;
  }
}

export function portableInvocation(
  config: PortableHook,
  env: NodeJS.ProcessEnv,
) {
  const { root, data } = config[portable];
  const command = executable(config.command, root);
  fs.mkdirSync(data, { recursive: true });
  const dataRoot = fs.realpathSync.native(data);
  if (process.platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (/^PLUGIN_(ROOT|DATA)$/i.test(key)) delete env[key];
    }
  }
  env['PLUGIN_ROOT'] = root;
  env['PLUGIN_DATA'] = dataRoot;
  return {
    command,
    args: config.args.map((arg) => expandPluginVariables(arg, root, dataRoot)),
    cwd: root,
  };
}
