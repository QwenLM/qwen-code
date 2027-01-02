/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  PluginManager,
  loadPluginFromDirectory,
  parsePluginIdentifier,
  type AdditionalPluginLoadOptions,
  type AdditionalPluginLoadResult,
  type InstalledPluginsState,
  type LoadedPlugin,
  type MCPServerConfig,
  type PluginError,
  type PluginManagerHost,
} from '@qwen-code/core';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import { isRecord } from './legacy-settings-keys.js';

const EXTENSION_MANIFEST_FILENAME = 'qwen-extension.json';
const EXTENSION_ENABLEMENT_FILENAME = 'extension-enablement.json';
const EXTENSION_SOURCE = 'qwen-extensions';
const SKIPPED_SUBDIRS = new Set(['extension-store', 'node_modules']);
const CONVENTION_ENTRIES = [
  '.qwen-plugin',
  '.claude-plugin',
  'skills',
  'agents',
  'commands',
  'hooks',
  'rules',
  '.mcp.json',
  'mcp.json',
  'QWEN.md',
];

interface LegacyExtensionManifest {
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly contextFileName?: string | readonly string[];
  readonly mcpServers?: Record<string, unknown>;
}

interface EnablementConfig {
  readonly overrides?: readonly string[];
}

function normalizeMatchPath(dirPath: string): string {
  let normalized = resolve(dirPath).replace(/\\/g, '/');
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  if (!normalized.endsWith('/')) normalized = `${normalized}/`;
  return normalized;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

function isEnabledForWorkspace(
  enablement: Record<string, EnablementConfig>,
  extensionName: string,
  cwd: string,
): boolean {
  const entry = enablement[extensionName];
  if (
    !entry ||
    !Array.isArray(entry.overrides) ||
    entry.overrides.length === 0
  ) {
    return true;
  }
  const target = normalizeMatchPath(cwd);
  let enabled = true;
  for (const rawRule of entry.overrides) {
    if (typeof rawRule !== 'string' || rawRule.length === 0) continue;
    const isDisable = rawRule.startsWith('!');
    const rawPattern = isDisable ? rawRule.slice(1) : rawRule;
    const includeSubdirs = rawPattern.endsWith('*');
    let base = includeSubdirs ? rawPattern.slice(0, -1) : rawPattern;
    base = base.replace(/\\/g, '/');
    if (!base.startsWith('/')) base = `/${base}`;
    if (!base.endsWith('/')) base = `${base}/`;
    const regex = globToRegExp(`${base}${includeSubdirs ? '*' : ''}`);
    if (regex.test(target)) {
      enabled = !isDisable;
    }
  }
  return enabled;
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return isRecord(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function readEnablementMap(
  extensionsDir: string,
): Record<string, EnablementConfig> {
  const raw = readJsonRecord(
    join(extensionsDir, EXTENSION_ENABLEMENT_FILENAME),
  );
  if (!raw) return {};
  const result: Record<string, EnablementConfig> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (isRecord(value) && Array.isArray(value['overrides'])) {
      result[name] = {
        overrides: value['overrides'].filter(
          (item): item is string => typeof item === 'string',
        ),
      };
    }
  }
  return result;
}

function readExtensionManifest(
  extDir: string,
): LegacyExtensionManifest | undefined {
  const raw = readJsonRecord(join(extDir, EXTENSION_MANIFEST_FILENAME));
  if (!raw) return undefined;
  const contextFileName =
    typeof raw['contextFileName'] === 'string'
      ? raw['contextFileName']
      : Array.isArray(raw['contextFileName'])
        ? raw['contextFileName'].filter(
            (item): item is string => typeof item === 'string',
          )
        : undefined;
  return {
    name: typeof raw['name'] === 'string' ? raw['name'].trim() : undefined,
    version:
      typeof raw['version'] === 'string' ? raw['version'].trim() : undefined,
    description:
      typeof raw['description'] === 'string' ? raw['description'] : undefined,
    contextFileName,
    mcpServers: isRecord(raw['mcpServers'])
      ? (raw['mcpServers'] as Record<string, unknown>)
      : undefined,
  };
}

function substituteExtensionVars(value: unknown, extDir: string): unknown {
  if (typeof value === 'string') {
    return value.replaceAll('${extensionPath}', extDir).replaceAll('${/}', sep);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteExtensionVars(item, extDir));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteExtensionVars(v, extDir);
    }
    return out;
  }
  return value;
}

function resolveContainedFile(
  extDir: string,
  relPath: string,
): string | undefined {
  const trimmed = relPath.trim();
  if (!trimmed) return undefined;
  const root = resolve(extDir);
  const candidate = resolve(root, trimmed);
  const rel = relative(root, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) return undefined;
  try {
    return statSync(candidate).isFile() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function looksLikeLegacyExtension(extDir: string): boolean {
  if (existsSync(join(extDir, EXTENSION_MANIFEST_FILENAME))) return true;
  return CONVENTION_ENTRIES.some((entry) => existsSync(join(extDir, entry)));
}

function enrichPluginFromExtensionManifest(
  plugin: LoadedPlugin,
  extDir: string,
  manifest: LegacyExtensionManifest | undefined,
): LoadedPlugin {
  let next: LoadedPlugin = plugin;

  if (manifest) {
    const manifestPatch: Partial<LoadedPlugin['manifest']> = {};
    if (manifest.version && next.manifest.version === 'local') {
      manifestPatch.version = manifest.version;
    }
    if (manifest.description && !next.manifest.description) {
      manifestPatch.description = manifest.description;
    }
    if (Object.keys(manifestPatch).length > 0) {
      next = {
        ...next,
        manifest: { ...next.manifest, ...manifestPatch },
      };
    }
  }

  if (manifest?.mcpServers) {
    const mergedServers: Record<string, MCPServerConfig> = {
      ...(next.mcpServers ?? {}),
    };
    let addedServer = false;
    for (const [serverName, rawConfig] of Object.entries(manifest.mcpServers)) {
      if (serverName in mergedServers || !isRecord(rawConfig)) continue;
      mergedServers[serverName] = substituteExtensionVars(
        rawConfig,
        extDir,
      ) as MCPServerConfig;
      addedServer = true;
    }
    if (addedServer) {
      next = { ...next, mcpServers: mergedServers };
    }
  }

  const rawContextFiles =
    manifest?.contextFileName !== undefined
      ? Array.isArray(manifest.contextFileName)
        ? manifest.contextFileName
        : [manifest.contextFileName]
      : ['QWEN.md'];
  const extraRules = rawContextFiles
    .map((file) => resolveContainedFile(extDir, file))
    .filter((file): file is string => file !== undefined);
  if (extraRules.length > 0) {
    const existing = next.rulesPaths ?? [];
    const deduped = [...existing];
    for (const file of extraRules) {
      if (!deduped.includes(file)) deduped.push(file);
    }
    next = { ...next, rulesPaths: deduped };
  }

  return next;
}

export interface QwenPluginManagerOptions {
  /** Override `~/.qwen/extensions` directory (used by tests). */
  readonly extensionsDir?: string;
}

export class QwenPluginManager extends PluginManager {
  private readonly extensionsDir?: string;

  constructor(host: PluginManagerHost, options?: QwenPluginManagerOptions) {
    super(host);
    this.extensionsDir = options?.extensionsDir;
  }

  protected override async loadAdditionalPlugins(
    state: InstalledPluginsState,
    options: AdditionalPluginLoadOptions,
  ): Promise<AdditionalPluginLoadResult> {
    const extensionsDir =
      this.extensionsDir ??
      join(getGlobalQwenDirLite(process.env), 'extensions');
    let dirEntries;
    try {
      dirEntries = readdirSync(extensionsDir, { withFileTypes: true });
    } catch {
      return { plugins: [], errors: [], claimedNames: new Set() };
    }

    const nativePluginNames = new Set(
      Object.keys(state.plugins).map((id) => parsePluginIdentifier(id).name),
    );
    const enablement = readEnablementMap(extensionsDir);
    const plugins: LoadedPlugin[] = [];
    const errors: PluginError[] = [];

    for (const entry of dirEntries) {
      if (
        (!entry.isDirectory() && !entry.isSymbolicLink()) ||
        entry.name.startsWith('.') ||
        SKIPPED_SUBDIRS.has(entry.name)
      ) {
        continue;
      }
      const extDir = join(extensionsDir, entry.name);
      try {
        if (!statSync(extDir).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!looksLikeLegacyExtension(extDir)) continue;

      const manifest = readExtensionManifest(extDir);
      const name = manifest?.name || entry.name;
      if (nativePluginNames.has(name)) continue;

      const disabledBySettings =
        options.disabledIds.has(name) ||
        options.disabledIds.has(`${name}@${EXTENSION_SOURCE}`);
      const enabled =
        !disabledBySettings &&
        isEnabledForWorkspace(enablement, name, this.host.cwd);

      if (options.purpose === 'session' && !enabled) {
        continue;
      }

      const loaded = await loadPluginFromDirectory(
        extDir,
        EXTENSION_SOURCE,
        EXTENSION_SOURCE,
        { nameOverride: name, enabled },
      );
      if (loaded.ok) {
        plugins.push(
          enrichPluginFromExtensionManifest(loaded.plugin, extDir, manifest),
        );
      } else {
        errors.push(loaded.error);
      }
    }

    return { plugins, errors, claimedNames: new Set() };
  }
}

export function createQwenPluginManager(
  host: PluginManagerHost,
  options?: QwenPluginManagerOptions,
): PluginManager {
  return new QwenPluginManager(host, options);
}
