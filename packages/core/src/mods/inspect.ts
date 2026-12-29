/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CLAUDE_CODE_EVENTS } from './claude-events.js';
import { loadModSource, readManifest } from './discovery.js';
import {
  isModMethod,
  MOD_READS,
  patternMatches,
  supportedModEvents,
} from './dispatch.js';
import { resolveModOptions, resolveModUnsupportedEvents } from './options.js';
import { MOD_RENDER_SITES, MOD_ROW_SITES } from './render-tree.js';
import { ModRuntime } from './runtime.js';
import type { ModInspection } from './types.js';

// What the hosts raise and answer: a terminal (Ink and OpenTUI), a headless
// run, and a Web Shell session, which offers no Mod commands and draws rows
// only.
const HOSTS = {
  terminal: { sites: MOD_RENDER_SITES, prompts: true, tools: true },
  headless: { sites: [], prompts: true, tools: true },
  webShell: {
    sites: MOD_RENDER_SITES.filter((site) => MOD_ROW_SITES.has(site)),
    prompts: false,
    tools: false,
  },
} as const;
export type ModHostName = keyof typeof HOSTS;
export const MOD_HOST_NAMES = Object.keys(HOSTS) as ModHostName[];

export interface ModSupport {
  name: string;
  runs: Record<ModHostName, boolean>;
  isUnknown?: true;
}

export interface ModReport {
  name: string;
  hooks: ModSupport[];
  calls: ModSupport[];
  /** Where the operator's `unsupportedEvents: "reject"` refuses it. */
  refusedOn: ModHostName[];
  /** The plugins it needs, which are not checked. */
  dependencies: string[];
}

const perHost = (
  runs: (host: (typeof HOSTS)[ModHostName], name: ModHostName) => boolean,
) =>
  Object.fromEntries(
    MOD_HOST_NAMES.map((name) => [name, runs(HOSTS[name], name)]),
  ) as Record<ModHostName, boolean>;

const eventsOf = (host: (typeof HOSTS)[ModHostName]) =>
  supportedModEvents({ ...host, stores: true, reads: true });

function hookSupport({
  pattern,
  sites,
}: ModInspection['hooks'][number]): ModSupport {
  const drawn = sites && patternMatches(pattern, 'ui.render') ? sites : null;
  return {
    name: drawn
      ? `${pattern} (${drawn.join(', ') || 'other components'})`
      : pattern,
    runs: perHost((host, name) =>
      eventsOf(host).some(
        (event) =>
          patternMatches(pattern, event) &&
          (event !== 'command.run' || name !== 'webShell') &&
          (event !== 'ui.render' ||
            !drawn ||
            drawn.some((site) => host.sites.some((own) => own === site))),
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
    (host, hostName) =>
      name === 'plugin.name' ||
      name === 'plugin.root' ||
      (MOD_READS as readonly string[]).includes(name) ||
      (isModMethod(name) &&
        (name !== 'prompt.submit' || host.prompts) &&
        (name !== 'command.register' || hostName !== 'webShell')),
  ),
});

/**
 * Says what the Mod in a directory registers and calls, and where each part
 * runs. It loads the module as a session does, but runs no hook. Undefined
 * where the directory has no Mod; throws where the Mod does not load.
 */
export async function inspectMod(
  directory: string,
  optionScopes: readonly unknown[] = [],
): Promise<ModReport | undefined> {
  const source = await loadModSource(directory);
  if (!source) return undefined;
  const { root, entry } = source;
  const manifest = {
    ...(await readManifest(root, '.claude-plugin/plugin.json')),
    ...(await readManifest(root, 'qwen-extension.json')),
  };
  const name = String(manifest['name'] ?? 'mod');
  const { hooks, calls } = await ModRuntime.inspect({
    id: name,
    name,
    source: { root, entry, source: source.source },
    options: resolveModOptions(source.userConfig, optionScopes, name),
  });
  const byName = new Map(
    hooks.map(hookSupport).map((support) => [support.name, support]),
  );
  return {
    name,
    hooks: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    calls: calls.map(callSupport),
    refusedOn:
      resolveModUnsupportedEvents(optionScopes, name) === 'reject'
        ? MOD_HOST_NAMES.filter((host) =>
            hooks.some(
              ({ pattern }) =>
                !eventsOf(HOSTS[host]).some((event) =>
                  patternMatches(pattern, event),
                ),
            ),
          )
        : [],
    dependencies: source.dependencies.map((dependency) => dependency.name),
  };
}
