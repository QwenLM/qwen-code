/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  AGENT_PLUGIN_MANIFEST,
  classifyAgentPluginSchema,
} from '../extension/agent-plugins-v1/manifest.js';
import { isPathWithin } from '../extension/agent-plugins-v1/paths.js';
import {
  resolveQwenExtensionManifest,
  validateName,
} from '../extension/extension-manifest.js';
import {
  assertMcpServerEntriesArePresent,
  readClaudeMcpConfig,
} from '../extension/extension-mcp-config.js';
import { readQoderMcpServers } from '../extension/qoder-mcp-config.js';
import {
  EXTENSIONS_CONFIG_FILENAME,
  INSTALL_METADATA_FILENAME,
  QODER_PLUGIN_MANIFEST,
  type JsonValue,
} from '../extension/variables.js';
import { CLAUDE_CODE_EVENTS } from './claude-events.js';
import {
  loadModSource,
  readManifest,
  readModFile,
  readModJson,
} from './discovery.js';
import {
  isModMethod,
  MOD_READS,
  patternMatches,
  record,
  supportedModEvents,
  type ModEvent,
} from './dispatch.js';
import { resolveModConfiguration } from './options.js';
import { MOD_RENDER_SITES, MOD_ROW_SITES } from './render-tree.js';
import { ModRuntime } from './runtime.js';
import type { ModInspection, ModToolDialect } from './types.js';

// The sidecar can contain a whole marketplace catalog, unlike a Mod manifest.
const MAX_INSTALL_METADATA_BYTES = 64 * 1024 * 1024;

const terminal = {
  surface: 'terminal',
  prompts: true,
  tools: true,
  commands: true,
} as const;
const HOSTS = {
  terminal: { ...terminal, sites: MOD_RENDER_SITES },
  inkScrollback: { ...terminal, sites: ['AbovePrompt'] },
  headless: {
    surface: null,
    sites: [],
    prompts: true,
    tools: true,
    commands: true,
  },
  webShell: {
    surface: 'desktop',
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
  /** Where the operator's `unsupportedEvents: "reject"` refuses it. */
  refusedOn: ModHostName[];
  /** The plugins it needs, which are not checked. */
  dependencies: string[];
}

const perHost = (runs: (host: Host) => boolean) =>
  Object.fromEntries(
    MOD_HOST_NAMES.map((name) => [name, runs(HOSTS[name])]),
  ) as Record<ModHostName, boolean>;

const eventsOf = (host: Host) =>
  supportedModEvents({ ...host, stores: true, reads: true });

function hookCanRun(
  { pattern, sites, surfaces, interactive }: ModInspection['hooks'][number],
  event: ModEvent,
  host: Host,
  toolDialect: ModToolDialect,
): boolean {
  if (!patternMatches(pattern, event)) return false;
  // Native tool arguments share the event's top level. The same field names
  // describe the tool's input when matched on that event.
  if (event === 'tool.call' && toolDialect === 'native') return true;
  const renders = event === 'ui.render';
  const startsSession = event === 'session.start';
  return (
    (!sites || (renders && host.sites.some((site) => sites.includes(site)))) &&
    (!surfaces ||
      ((renders || startsSession) && surfaces.includes(host.surface))) &&
    (!interactive ||
      (startsSession && interactive.includes(host.surface !== null))) &&
    (event !== 'command.run' || host.commands)
  );
}

function hookSupport(
  hook: ModInspection['hooks'][number],
  toolDialect: ModToolDialect,
): ModSupport {
  const { pattern, sites, surfaces, interactive } = hook;
  const matchers: string[] = [];
  if (toolDialect !== 'native' || !patternMatches(pattern, 'tool.call')) {
    if (sites && patternMatches(pattern, 'ui.render'))
      matchers.push(sites.join(', ') || 'other components');
    if (surfaces)
      matchers.push(`surface=${surfaces.map(String).join('|') || 'none'}`);
    if (interactive)
      matchers.push(`isInteractive=${interactive.join('|') || 'none'}`);
  }
  return {
    name: matchers.length ? `${pattern} (${matchers.join(', ')})` : pattern,
    runs: perHost((host) =>
      eventsOf(host).some((event) =>
        hookCanRun(hook, event, host, toolDialect),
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

function ignoreUnrecognizedJson(error: unknown): undefined {
  if (
    error instanceof SyntaxError ||
    (error as NodeJS.ErrnoException).code === 'EISDIR'
  )
    return undefined;
  throw error;
}

async function readFormatFile(
  root: string,
  relative: string,
  { ignoreOutside = false } = {},
): Promise<string | undefined> {
  const candidate = path.resolve(root, relative);
  if (
    ignoreOutside &&
    (path.isAbsolute(relative) || !isPathWithin(root, candidate))
  )
    return undefined;
  try {
    const entry = await realpath(candidate);
    if (ignoreOutside && !isPathWithin(root, entry)) return undefined;
    return (await readModFile(root, entry)).source;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

async function readFormatProbe(
  root: string,
  relative: string,
  options?: { ignoreOutside?: boolean },
): Promise<unknown> {
  const source = await readFormatFile(root, relative, options);
  return source === undefined
    ? undefined
    : (JSON.parse(source.replace(/^\uFEFF/, '')) as unknown);
}

/**
 * Says what the Mod in a directory registers and calls, and where each part
 * runs. It loads the module as a session does, but runs no hook. Undefined
 * where the directory has no Mod; throws where the Mod does not load.
 */
export async function inspectMod(
  directory: string,
  optionScopes: readonly unknown[] = [],
): Promise<ModReport | undefined> {
  const root = await realpath(directory);
  const agentPlugin = await readFormatProbe(root, AGENT_PLUGIN_MANIFEST).catch(
    ignoreUnrecognizedJson,
  );
  if (classifyAgentPluginSchema(agentPlugin) !== 'unrelated') return undefined;
  const native = await readManifest(root, EXTENSIONS_CONFIG_FILENAME);
  const geminiProbe = native
    ? undefined
    : await readFormatProbe(root, 'gemini-extension.json', {
        ignoreOutside: true,
      });
  const gemini =
    record(geminiProbe) &&
    typeof geminiProbe['name'] === 'string' &&
    typeof geminiProbe['version'] === 'string'
      ? geminiProbe
      : undefined;
  const qoder =
    native || gemini
      ? undefined
      : await readManifest(root, QODER_PLUGIN_MANIFEST);
  const manifest =
    native ??
    gemini ??
    qoder ??
    (await readManifest(root, '.claude-plugin/plugin.json'));
  if (!manifest) return undefined;
  if (gemini && !gemini['version'])
    throw new Error(
      'Gemini extension config must have name and version fields',
    );
  const qwenManifest =
    native ??
    (gemini
      ? { name: gemini['name'], settings: gemini['settings'] }
      : undefined);
  const name = qwenManifest
    ? resolveQwenExtensionManifest(
        qwenManifest as JsonValue,
        root,
        process.cwd(),
        'en',
      ).name
    : manifest['name'];
  if (typeof name !== 'string' || !name)
    throw new Error('Extension manifest must have a name.');
  if (!qwenManifest) validateName(name);
  if (qoder) {
    await readQoderMcpServers(root, qoder['mcpServers'], (relative) =>
      readFormatFile(root, relative, { ignoreOutside: true }),
    );
  } else if (qwenManifest) {
    assertMcpServerEntriesArePresent(manifest['mcpServers']);
  } else {
    const { servers } = await readClaudeMcpConfig(
      root,
      manifest['mcpServers'],
      true,
    );
    assertMcpServerEntriesArePresent(servers);
  }
  const source = await loadModSource(
    root,
    qoder ? QODER_PLUGIN_MANIFEST : undefined,
  );
  if (!source) return undefined;
  const metadata = await readModJson(
    root,
    INSTALL_METADATA_FILENAME,
    MAX_INSTALL_METADATA_BYTES,
  ).catch(ignoreUnrecognizedJson);
  const marketplaceConfig = record(metadata)
    ? metadata['marketplaceConfig']
    : undefined;
  const marketplace =
    record(marketplaceConfig) && typeof marketplaceConfig['name'] === 'string'
      ? marketplaceConfig['name']
      : undefined;
  const configuration = resolveModConfiguration(
    source.userConfig,
    optionScopes,
    name,
    marketplace,
  );
  const { hooks, calls } = await ModRuntime.inspect({
    id: name,
    name,
    source: { root, entry: source.entry, source: source.source },
    ...configuration,
  });
  return {
    name,
    hooks: hooks
      .map((hook) => hookSupport(hook, configuration.toolDialect))
      .sort((a, b) => a.name.localeCompare(b.name)),
    calls: calls.map(callSupport),
    refusedOn:
      configuration.unsupportedEvents === 'reject'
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
