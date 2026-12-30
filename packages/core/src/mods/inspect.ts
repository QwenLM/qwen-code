/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getAgentPluginSchemaStatus } from '../extension/agent-plugins-v1/manifest.js';
import { CLAUDE_CODE_EVENTS } from './claude-events.js';
import { loadModSource, readManifest } from './discovery.js';
import {
  isModMethod,
  MOD_READS,
  patternMatches,
  supportedModEvents,
} from './dispatch.js';
import { resolveModOptions } from './options.js';
import { MOD_RENDER_SITES, MOD_ROW_SITES } from './render-tree.js';
import { ModRuntime } from './runtime.js';
import type { ModInspection } from './types.js';

// OpenTUI offers all terminal sites. The report states the condition for
// reply and thinking rows in Ink.
const HOSTS = {
  terminal: {
    sites: MOD_RENDER_SITES,
    prompts: true,
    tools: true,
    commands: true,
  },
  headless: { sites: [], prompts: true, tools: true, commands: true },
  webShell: {
    sites: MOD_RENDER_SITES.filter((site) => MOD_ROW_SITES.has(site)),
    prompts: false,
    tools: false,
    commands: false,
  },
} as const;
export type ModHostName = keyof typeof HOSTS;
export const MOD_HOST_NAMES = Object.keys(HOSTS) as ModHostName[];
type Host = (typeof HOSTS)[ModHostName];

export interface ModSupport {
  name: string;
  runs: Record<ModHostName, boolean>;
  isUnknown?: true;
}

export interface ModReport {
  name: string;
  hooks: ModSupport[];
  calls: ModSupport[];
  /** The required options without a default, which no value was given for. */
  missingOptions: string[];
  /** The plugins it needs, which are not checked. */
  dependencies: string[];
}

const perHost = (runs: (host: Host) => boolean) =>
  Object.fromEntries(
    MOD_HOST_NAMES.map((name) => [name, runs(HOSTS[name])]),
  ) as Record<ModHostName, boolean>;

function hookSupport({
  pattern,
  sites,
}: ModInspection['hooks'][number]): ModSupport {
  const componentLabel = patternMatches(pattern, 'ui.render')
    ? sites?.join(', ') || 'other components'
    : 'component matcher';
  return {
    name: sites ? `${pattern} (${componentLabel})` : pattern,
    runs: perHost((host) =>
      supportedModEvents({ ...host, stores: true, reads: true }).some(
        (event) =>
          patternMatches(pattern, event) &&
          (event !== 'command.run' || host.commands) &&
          // A matcher on `component` needs an event that carries one: a drawn
          // site, or a tool call, whose arguments can have any name.
          (!sites ||
            event === 'tool.call' ||
            (event === 'ui.render' &&
              host.sites.some((site) => sites.includes(site)))),
      ),
    ),
    ...(!pattern.endsWith('*') &&
      !CLAUDE_CODE_EVENTS.includes(pattern.replace(/^!/, '')) && {
        isUnknown: true as const,
      }),
  };
}

const callSupport = (name: string): ModSupport => ({
  name: `$.${name}`,
  runs: perHost(
    (host) =>
      name === 'plugin.name' ||
      name === 'plugin.root' ||
      (MOD_READS as readonly string[]).includes(name) ||
      (isModMethod(name) && (name !== 'prompt.submit' || host.prompts)),
  ),
});

/**
 * Says what the Mod in a directory registers and calls, and where each part
 * runs. It loads the module as a session does, with the default options, and
 * runs no hook. Undefined where the directory has no Mod; throws where the Mod
 * does not load.
 */
export async function inspectMod(
  directory: string,
): Promise<ModReport | undefined> {
  const source = await loadModSource(directory);
  if (!source) return undefined;
  const { root, entry } = source;
  if (getAgentPluginSchemaStatus(root) !== 'unrelated')
    throw new Error('Qwen Code runs no Mods from an Agent Plugins package.');
  const manifest =
    (await readManifest(root, 'qwen-extension.json')) ??
    (await readManifest(root, '.claude-plugin/plugin.json'));
  if (!manifest)
    throw new Error(
      'There is no qwen-extension.json or .claude-plugin/plugin.json. An extension in another format gets one when it is installed.',
    );
  const name = manifest['name'];
  if (typeof name !== 'string' || !name)
    throw new Error('The extension manifest has no name.');
  const missingOptions: string[] = [];
  const options = resolveModOptions(
    source.userConfig,
    [],
    name,
    undefined,
    (key) => missingOptions.push(key),
  );
  const { hooks, calls } = await ModRuntime.inspect({
    id: name,
    name,
    source: { root, entry, source: source.source },
    options,
  }).catch((error: Error) => {
    if (missingOptions.length)
      error.message += ` (checked without its required options: ${missingOptions.join(', ')})`;
    throw error;
  });
  const byName = new Map(
    hooks.map(hookSupport).map((support) => [support.name, support]),
  );
  return {
    name,
    hooks: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    calls: calls.map(callSupport),
    missingOptions,
    dependencies: source.dependencies.map((dependency) => dependency.name),
  };
}
