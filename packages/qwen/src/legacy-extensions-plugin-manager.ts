/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  PluginManager,
  deriveCommandName,
  isSubpath,
  loadPluginFromDirectory,
  looksLikePluginRoot,
  parsePluginIdentifier,
  type AdditionalPluginLoadOptions,
  type AdditionalPluginLoadResult,
  type BuildPluginRuntimeItemsOptions,
  type CommandMetadata,
  type InstalledPluginsState,
  type LoadedPlugin,
  type MCPServerConfig,
  type PluginComponent,
  type PluginError,
  type PluginHooksConfig,
  type PluginManagerHost,
  type PluginRuntimeItem,
} from '@qwen-code/core';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import { isRecord } from './legacy-settings-keys.js';

const EXTENSION_MANIFEST_FILENAME = 'qwen-extension.json';
const EXTENSION_ENABLEMENT_FILENAME = 'extension-enablement.json';
const EXTENSION_PREFERENCES_FILENAME = 'extension-preferences.json';
const INSTALL_METADATA_FILENAME = '.qwen-extension-install.json';
const EXTENSION_SOURCE = 'qwen-extensions';
const SKIPPED_SUBDIRS = new Set(['extension-store', 'node_modules']);
const DEFAULT_CONTEXT_FILES = ['QWEN.md', 'AGENTS.md'] as const;
const RULE_FILE_EXT_RE = /\.(md|mdc)$/;

interface LegacyExtensionManifest {
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly contextFileName?: string | readonly string[];
  readonly mcpServers?: Record<string, unknown>;
  readonly hooks?: unknown;
  readonly commands?: readonly string[];
  readonly skills?: readonly string[];
  readonly agents?: readonly string[];
  readonly workflows?: readonly string[];
  readonly settings?: Record<string, unknown>;
  readonly skillStates?: Readonly<Record<string, boolean>>;
  readonly skillStatesInvalid?: boolean;
}

interface EnablementConfig {
  readonly overrides: readonly string[];
}

type JsonRecordReadResult =
  | { readonly status: 'ok'; readonly data: Record<string, unknown> }
  | { readonly status: 'missing' }
  | { readonly status: 'error'; readonly reason: string };

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readJsonRecordResult(filePath: string): JsonRecordReadResult {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isErrnoWithCode(error, 'ENOENT')) {
      return { status: 'missing' };
    }
    return { status: 'error', reason: errorMessage(error) };
  }
  try {
    const parsed: unknown = JSON.parse(stripBom(rawText));
    if (!isRecord(parsed)) {
      return { status: 'error', reason: 'Expected a JSON object' };
    }
    return { status: 'ok', data: parsed as Record<string, unknown> };
  } catch (error) {
    return { status: 'error', reason: errorMessage(error) };
  }
}

function normalizeMatchPath(dirPath: string): string {
  let normalized = resolve(dirPath).replace(/\\/g, '/');
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  if (!normalized.endsWith('/')) normalized = `${normalized}/`;
  return normalized;
}

function getWorkspaceMatchTargets(cwd: string): string[] {
  const resolved = resolve(cwd);
  const lexical = normalizeMatchPath(resolved);
  try {
    const canonical = normalizeMatchPath(realpathSync.native(resolved));
    return canonical === lexical ? [lexical] : [lexical, canonical];
  } catch {
    return [lexical];
  }
}

/**
 * Matches a wildcard pattern where only `*` acts as a wildcard (`?` is literal).
 * Iterative two-pointer matching avoids regex backtracking on multi-`*` rules.
 */
function matchesStarPattern(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi++;
      matchIdx = ti;
    } else if (pi < pattern.length && pattern[pi] === text[ti]) {
      pi++;
      ti++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      ti = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') {
    pi++;
  }
  return pi === pattern.length;
}

function isEnabledForWorkspace(
  enablement: Readonly<Record<string, EnablementConfig>>,
  corruptEntries: ReadonlySet<string>,
  extensionName: string,
  cwd: string,
): boolean {
  if (corruptEntries.has(extensionName)) {
    return false;
  }
  const entry = enablement[extensionName];
  if (!entry || entry.overrides.length === 0) {
    return true;
  }
  const targets = getWorkspaceMatchTargets(cwd);
  let enabled = true;
  for (const rawRule of entry.overrides) {
    if (rawRule.length === 0) continue;
    const isDisable = rawRule.startsWith('!');
    const rawPattern = isDisable ? rawRule.slice(1) : rawRule;
    const includeSubdirs = rawPattern.endsWith('*');
    let base = includeSubdirs ? rawPattern.slice(0, -1) : rawPattern;
    base = base.replace(/\\/g, '/');
    if (!base.startsWith('/')) base = `/${base}`;
    if (!base.endsWith('/')) base = `${base}/`;
    const pattern = `${base}${includeSubdirs ? '*' : ''}`;
    if (targets.some((target) => matchesStarPattern(pattern, target))) {
      enabled = !isDisable;
    }
  }
  return enabled;
}

function readEnablementMap(
  extensionsDir: string,
  errors: PluginError[],
): {
  readonly ok: boolean;
  readonly map: Record<string, EnablementConfig>;
  readonly corruptEntries: Set<string>;
} {
  const filePath = join(extensionsDir, EXTENSION_ENABLEMENT_FILENAME);
  const read = readJsonRecordResult(filePath);
  if (read.status === 'missing') {
    return { ok: true, map: {}, corruptEntries: new Set() };
  }
  if (read.status === 'error') {
    errors.push({
      type: 'generic-error',
      source: EXTENSION_SOURCE,
      error: `Failed to read ${filePath}: ${read.reason}`,
    });
    return { ok: false, map: {}, corruptEntries: new Set() };
  }
  const map: Record<string, EnablementConfig> = {};
  const corruptEntries = new Set<string>();
  for (const [name, value] of Object.entries(read.data)) {
    if (
      !isRecord(value) ||
      !Array.isArray(value['overrides']) ||
      value['overrides'].some((item) => typeof item !== 'string')
    ) {
      corruptEntries.add(name);
      errors.push({
        type: 'generic-error',
        source: EXTENSION_SOURCE,
        plugin: name,
        error: `Invalid enablement entry for "${name}" in ${filePath}`,
      });
      continue;
    }
    map[name] = {
      overrides: value['overrides'] as string[],
    };
  }
  return { ok: true, map, corruptEntries };
}

function readDisabledMcpServers(
  extensionsDir: string,
): Map<string, Set<string>> {
  const read = readJsonRecordResult(
    join(extensionsDir, EXTENSION_PREFERENCES_FILENAME),
  );
  const disabled = new Map<string, Set<string>>();
  if (read.status !== 'ok' || !isRecord(read.data['disabledMcpServers'])) {
    return disabled;
  }
  for (const [extName, rawServers] of Object.entries(
    read.data['disabledMcpServers'],
  )) {
    if (!Array.isArray(rawServers)) continue;
    const names = rawServers.filter(
      (item): item is string => typeof item === 'string',
    );
    if (names.length > 0) {
      disabled.set(extName, new Set(names));
    }
  }
  return disabled;
}

function readStringOrStringArray(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function parseSkillStatesField(value: unknown): {
  readonly skillStates?: Record<string, boolean>;
  readonly invalid?: boolean;
} {
  if (value === undefined) return {};
  if (!isRecord(value)) return { invalid: true };
  const result: Record<string, boolean> = {};
  for (const [rawName, enabled] of Object.entries(value)) {
    const normalized = rawName.trim().toLowerCase();
    if (!normalized || typeof enabled !== 'boolean') {
      return { invalid: true };
    }
    result[normalized] = enabled;
  }
  return { skillStates: result };
}

function readExtensionManifest(
  extDir: string,
  entryName: string,
  errors: PluginError[],
):
  | {
      readonly ok: true;
      readonly manifest: LegacyExtensionManifest | undefined;
    }
  | { readonly ok: false } {
  const manifestPath = join(extDir, EXTENSION_MANIFEST_FILENAME);
  const read = readJsonRecordResult(manifestPath);
  if (read.status === 'missing') {
    return { ok: true, manifest: undefined };
  }
  if (read.status === 'error') {
    errors.push({
      type: 'manifest-parse-error',
      source: EXTENSION_SOURCE,
      plugin: entryName,
      manifestPath,
      parseError: read.reason,
    });
    return { ok: false };
  }
  const raw = read.data;
  const contextFileName =
    typeof raw['contextFileName'] === 'string'
      ? raw['contextFileName']
      : Array.isArray(raw['contextFileName'])
        ? raw['contextFileName'].filter(
            (item): item is string => typeof item === 'string',
          )
        : undefined;
  const parsedSkillStates = parseSkillStatesField(raw['skillStates']);
  const allowlistedSettings =
    isRecord(raw['settings']) && typeof raw['settings']['agent'] === 'string'
      ? { agent: raw['settings']['agent'] }
      : undefined;
  return {
    ok: true,
    manifest: {
      name: typeof raw['name'] === 'string' ? raw['name'].trim() : undefined,
      version:
        typeof raw['version'] === 'string' ? raw['version'].trim() : undefined,
      description:
        typeof raw['description'] === 'string' ? raw['description'] : undefined,
      contextFileName,
      mcpServers: isRecord(raw['mcpServers'])
        ? (raw['mcpServers'] as Record<string, unknown>)
        : undefined,
      hooks: raw['hooks'],
      commands: readStringOrStringArray(raw['commands']),
      skills: readStringOrStringArray(raw['skills']),
      agents: readStringOrStringArray(raw['agents']),
      workflows: readStringOrStringArray(raw['workflows']),
      settings: allowlistedSettings,
      skillStates: parsedSkillStates.skillStates,
      skillStatesInvalid: parsedSkillStates.invalid,
    },
  };
}

function resolveExtensionRoot(
  extDir: string,
  entryName: string,
  errors: PluginError[],
): string | undefined {
  const metadataPath = join(extDir, INSTALL_METADATA_FILENAME);
  const read = readJsonRecordResult(metadataPath);
  if (read.status === 'missing') {
    return extDir;
  }
  if (read.status === 'error') {
    errors.push({
      type: 'manifest-parse-error',
      source: EXTENSION_SOURCE,
      plugin: entryName,
      manifestPath: metadataPath,
      parseError: read.reason,
    });
    return undefined;
  }
  if (read.data['type'] !== 'link') {
    return extDir;
  }
  const rawSource =
    typeof read.data['source'] === 'string' ? read.data['source'].trim() : '';
  if (!rawSource) {
    errors.push({
      type: 'generic-error',
      source: EXTENSION_SOURCE,
      plugin: entryName,
      error: `Linked extension "${entryName}" is missing a valid source path in ${metadataPath}`,
    });
    return undefined;
  }
  const target = isAbsolute(rawSource)
    ? resolve(rawSource)
    : resolve(extDir, rawSource);
  try {
    if (!statSync(target).isDirectory()) {
      errors.push({
        type: 'generic-error',
        source: EXTENSION_SOURCE,
        plugin: entryName,
        error: `Linked extension "${entryName}" source is not a directory: ${target}`,
      });
      return undefined;
    }
  } catch (error) {
    errors.push({
      type: 'generic-error',
      source: EXTENSION_SOURCE,
      plugin: entryName,
      error: `Linked extension "${entryName}" source not accessible (${target}): ${errorMessage(error)}`,
    });
    return undefined;
  }
  return target;
}

function substituteExtensionVars(
  value: unknown,
  extDir: string,
  workspaceDir: string,
): unknown {
  if (typeof value === 'string') {
    return value
      .replaceAll('${extensionPath}', () => extDir)
      .replaceAll('${CLAUDE_PLUGIN_ROOT}', () => extDir)
      .replaceAll('${workspacePath}', () => workspaceDir)
      .replaceAll('${/}', () => sep)
      .replaceAll('${pathSeparator}', () => sep);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      substituteExtensionVars(item, extDir, workspaceDir),
    );
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteExtensionVars(v, extDir, workspaceDir);
    }
    return out;
  }
  return value;
}

function resolveContainedPath(
  extDir: string,
  relPath: string,
  kind: 'file' | 'dir' | 'any' = 'any',
):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'empty' | 'outside' | 'not-found' } {
  const trimmed = relPath.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  const root = resolve(extDir);
  const candidate = resolve(root, trimmed);
  if (!isSubpath(root, candidate)) {
    return { ok: false, reason: 'outside' };
  }
  try {
    const stat = statSync(candidate);
    if (kind === 'file' && !stat.isFile()) {
      return { ok: false, reason: 'not-found' };
    }
    if (kind === 'dir' && !stat.isDirectory()) {
      return { ok: false, reason: 'not-found' };
    }
    return { ok: true, path: candidate };
  } catch {
    return { ok: false, reason: 'not-found' };
  }
}

function isRealpathContained(rootDir: string, candidatePath: string): boolean {
  try {
    return isSubpath(
      realpathSync.native(resolve(rootDir)),
      realpathSync.native(resolve(candidatePath)),
    );
  } catch {
    return false;
  }
}

async function looksLikeLegacyExtension(extDir: string): Promise<boolean> {
  if (existsSync(join(extDir, EXTENSION_MANIFEST_FILENAME))) return true;
  if (
    existsSync(join(extDir, 'QWEN.md')) ||
    existsSync(join(extDir, 'AGENTS.md'))
  ) {
    return true;
  }
  return looksLikePluginRoot(extDir);
}

function validateHooksRecord(raw: unknown): PluginHooksConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const candidate = isRecord(raw['hooks']) ? raw['hooks'] : raw;
  const out: Record<string, unknown[]> = {};
  for (const [key, value] of Object.entries(candidate)) {
    if (
      key === 'description' &&
      typeof value === 'string' &&
      candidate === raw
    ) {
      continue;
    }
    if (!Array.isArray(value) || !value.every((entry) => isRecord(entry))) {
      return undefined;
    }
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? (out as PluginHooksConfig) : undefined;
}

function mergeHooksConfigs(
  base: PluginHooksConfig | undefined,
  extra: PluginHooksConfig | undefined,
): PluginHooksConfig | undefined {
  if (!base && !extra) return undefined;
  if (!base) return extra;
  if (!extra) return base;
  const merged: PluginHooksConfig = { ...base };
  for (const [eventName, defs] of Object.entries(extra)) {
    const key = eventName as keyof PluginHooksConfig;
    const existing = merged[key] ?? [];
    merged[key] = [...existing, ...(defs ?? [])] as typeof existing;
  }
  return merged;
}

function loadLegacyHooksFile(
  filePath: string,
  extDir: string,
  workspaceDir: string,
  pluginName: string,
  warnings: PluginError[],
): PluginHooksConfig | undefined {
  if (!isRealpathContained(extDir, filePath)) {
    warnings.push({
      type: 'component-load-failed',
      source: EXTENSION_SOURCE,
      plugin: pluginName,
      component: 'hooks',
      path: filePath,
      reason: 'Path resolves outside the plugin root',
    });
    return undefined;
  }
  const read = readJsonRecordResult(filePath);
  if (read.status !== 'ok') {
    warnings.push({
      type: 'hook-load-failed',
      source: EXTENSION_SOURCE,
      plugin: pluginName,
      hookPath: filePath,
      reason:
        read.status === 'error'
          ? read.reason
          : `Hooks file not found: ${filePath}`,
    });
    return undefined;
  }
  const hydrated = substituteExtensionVars(read.data, extDir, workspaceDir);
  const parsed = validateHooksRecord(hydrated);
  if (!parsed) {
    warnings.push({
      type: 'hook-load-failed',
      source: EXTENSION_SOURCE,
      plugin: pluginName,
      hookPath: filePath,
      reason: 'Invalid hooks configuration structure',
    });
    return undefined;
  }
  return parsed;
}

function resolveLegacyManifestHooks(
  hooksField: unknown,
  extDir: string,
  workspaceDir: string,
  pluginName: string,
  warnings: PluginError[],
): PluginHooksConfig | undefined {
  if (!hooksField) return undefined;
  const entries = Array.isArray(hooksField) ? hooksField : [hooksField];
  let merged: PluginHooksConfig | undefined;
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const resolved = resolveContainedPath(extDir, entry, 'file');
      if (!resolved.ok) {
        if (resolved.reason === 'outside') {
          warnings.push({
            type: 'component-load-failed',
            source: EXTENSION_SOURCE,
            plugin: pluginName,
            component: 'hooks',
            path: resolve(extDir, entry),
            reason: 'Path resolves outside the plugin root',
          });
        } else if (resolved.reason === 'not-found') {
          warnings.push({
            type: 'path-not-found',
            source: EXTENSION_SOURCE,
            plugin: pluginName,
            path: resolve(extDir, entry),
            component: 'hooks',
          });
        }
        continue;
      }
      const loaded = loadLegacyHooksFile(
        resolved.path,
        extDir,
        workspaceDir,
        pluginName,
        warnings,
      );
      merged = mergeHooksConfigs(merged, loaded);
    } else if (isRecord(entry)) {
      const hydrated = substituteExtensionVars(entry, extDir, workspaceDir);
      const parsed = validateHooksRecord(hydrated);
      if (!parsed) {
        warnings.push({
          type: 'hook-load-failed',
          source: EXTENSION_SOURCE,
          plugin: pluginName,
          hookPath: join(extDir, EXTENSION_MANIFEST_FILENAME),
          reason: 'Invalid inline hooks configuration',
        });
        continue;
      }
      merged = mergeHooksConfigs(merged, parsed);
    }
  }
  return merged;
}

function validateLegacyMcpServerConfig(config: unknown): string | undefined {
  if (!isRecord(config)) return 'Server configuration must be an object';
  if (
    config['command'] !== undefined &&
    typeof config['command'] !== 'string'
  ) {
    return 'command must be a string';
  }
  if (
    config['args'] !== undefined &&
    (!Array.isArray(config['args']) ||
      config['args'].some((arg) => typeof arg !== 'string'))
  ) {
    return 'args must be an array of strings';
  }
  if (config['env'] !== undefined) {
    if (
      !isRecord(config['env']) ||
      Object.values(config['env']).some((val) => typeof val !== 'string')
    ) {
      return 'env must be a record of string values';
    }
  }
  if (config['url'] !== undefined && typeof config['url'] !== 'string') {
    return 'url must be a string';
  }
  if (
    config['httpUrl'] !== undefined &&
    typeof config['httpUrl'] !== 'string'
  ) {
    return 'httpUrl must be a string';
  }
  if (config['type'] !== undefined && typeof config['type'] !== 'string') {
    return 'type must be a string';
  }
  return undefined;
}

function resolveDeclaredResourcePaths(
  extDir: string,
  pluginName: string,
  relPaths: readonly string[] | undefined,
  component: PluginComponent,
  existingPrimary: string | undefined,
  existingExtra: readonly string[] | undefined,
  warnings: PluginError[],
): string[] | undefined {
  if (!relPaths || relPaths.length === 0) {
    return existingExtra ? [...existingExtra] : undefined;
  }
  const deduped = existingExtra ? [...existingExtra] : [];
  for (const relPath of relPaths) {
    const resolved = resolveContainedPath(extDir, relPath, 'any');
    if (!resolved.ok) {
      if (resolved.reason === 'outside') {
        warnings.push({
          type: 'component-load-failed',
          source: EXTENSION_SOURCE,
          plugin: pluginName,
          component,
          path: resolve(extDir, relPath),
          reason: 'Path resolves outside the plugin root',
        });
      } else if (resolved.reason === 'not-found') {
        warnings.push({
          type: 'path-not-found',
          source: EXTENSION_SOURCE,
          plugin: pluginName,
          path: resolve(extDir, relPath),
          component,
        });
      }
      continue;
    }
    if (resolved.path === existingPrimary || deduped.includes(resolved.path)) {
      continue;
    }
    deduped.push(resolved.path);
  }
  return deduped.length > 0 ? deduped : undefined;
}

function findDirectSkillFile(dir: string): string | undefined {
  try {
    const entries = readdirSync(dir);
    const match = entries.find((entry) => /^skill\.md$/i.test(entry));
    if (!match) return undefined;
    const candidate = join(dir, match);
    return statSync(candidate).isFile() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function readSkillAuthoredName(skillDir: string, skillFile: string): string {
  try {
    const raw = stripBom(readFileSync(skillFile, 'utf8'));
    const { frontmatter } = parseSimpleCommandFrontmatter(raw);
    if (frontmatter.name && frontmatter.name.trim().length > 0) {
      return frontmatter.name.trim();
    }
  } catch {
    // Fall back to directory basename.
  }
  return basename(skillDir);
}

function collectLeafSkillDirs(rootDir: string, out: string[]): void {
  const directSkill = findDirectSkillFile(rootDir);
  if (directSkill) {
    out.push(rootDir);
    return;
  }
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(rootDir, entry.name);
    try {
      if (statSync(fullPath).isDirectory()) {
        collectLeafSkillDirs(fullPath, out);
      }
    } catch {
      // Skip unreadable entries.
    }
  }
}

function applySkillStatesFilter(
  plugin: LoadedPlugin,
  skillStates: Readonly<Record<string, boolean>> | undefined,
): LoadedPlugin {
  if (!skillStates || !Object.values(skillStates).some((enabled) => !enabled)) {
    return plugin;
  }
  const sourceDirs: string[] = [];
  if (plugin.skillsPath) sourceDirs.push(plugin.skillsPath);
  if (plugin.skillsPaths) sourceDirs.push(...plugin.skillsPaths);
  if (sourceDirs.length === 0) return plugin;

  const leafDirs: string[] = [];
  for (const dir of sourceDirs) {
    collectLeafSkillDirs(dir, leafDirs);
  }
  const enabledDirs: string[] = [];
  for (const leafDir of leafDirs) {
    const skillFile = findDirectSkillFile(leafDir);
    if (!skillFile) continue;
    const authoredName = readSkillAuthoredName(leafDir, skillFile)
      .trim()
      .toLowerCase();
    const enabled = Object.hasOwn(skillStates, authoredName)
      ? skillStates[authoredName]!
      : true;
    if (enabled && !enabledDirs.includes(leafDir)) {
      enabledDirs.push(leafDir);
    }
  }

  return {
    ...plugin,
    skillsPath: undefined,
    skillsPaths: enabledDirs.length > 0 ? enabledDirs : undefined,
  };
}

interface ParsedCommandFrontmatter {
  name?: string;
  description?: string;
  argumentHint?: string;
  model?: string;
  allowedTools?: string[];
  context?: 'fork' | 'inline';
  arguments?: string[];
  effort?: string;
  agent?: string;
}

function parseInlineYamlList(value: string): string[] | undefined {
  if (!value.startsWith('[') || !value.endsWith(']')) return undefined;
  return value
    .slice(1, -1)
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

function parseSimpleCommandFrontmatter(raw: string): {
  readonly frontmatter: ParsedCommandFrontmatter;
  readonly body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  const trimmed = normalized.trimStart();
  if (!trimmed.startsWith('---\n') && trimmed !== '---') {
    return { frontmatter: {}, body: raw };
  }
  const endIndex = trimmed.indexOf('\n---', 3);
  if (endIndex === -1) {
    return { frontmatter: {}, body: raw };
  }
  const yamlBlock = trimmed.slice(4, endIndex);
  const afterClose = trimmed.slice(endIndex + 4);
  const body = afterClose.startsWith('\n') ? afterClose.slice(1) : afterClose;
  const frontmatter: ParsedCommandFrontmatter = {};
  const lines = yamlBlock.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i]!.trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const colonIdx = stripped.indexOf(':');
    if (colonIdx === -1) continue;
    const key = stripped.slice(0, colonIdx).trim();
    let value = stripped.slice(colonIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    const collectBlockList = (): string[] => {
      const items: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j]!.trim();
        if (line.startsWith('- ')) {
          items.push(
            line
              .slice(2)
              .trim()
              .replace(/^['"]|['"]$/g, ''),
          );
        } else if (line && !line.startsWith('#')) {
          break;
        }
      }
      return items;
    };

    switch (key) {
      case 'name':
        if (value) frontmatter.name = value;
        break;
      case 'description':
        if (value) frontmatter.description = value;
        break;
      case 'argument-hint':
      case 'argumentHint':
        if (value && !frontmatter.argumentHint)
          frontmatter.argumentHint = value;
        break;
      case 'model':
        if (value) frontmatter.model = value;
        break;
      case 'context':
        if (value === 'fork' || value === 'inline') {
          frontmatter.context = value;
        }
        break;
      case 'allowed-tools':
      case 'allowedTools': {
        if (frontmatter.allowedTools) break;
        const inlineArr = parseInlineYamlList(value);
        if (inlineArr) {
          frontmatter.allowedTools = inlineArr;
        } else if (value) {
          frontmatter.allowedTools = value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          const block = collectBlockList();
          if (block.length > 0) frontmatter.allowedTools = block;
        }
        break;
      }
      case 'arguments': {
        if (frontmatter.arguments) break;
        const inlineArr = parseInlineYamlList(value);
        if (inlineArr) {
          frontmatter.arguments = inlineArr;
        } else if (value) {
          frontmatter.arguments = value.includes(',')
            ? value
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : value.split(/\s+/).filter(Boolean);
        } else {
          const block = collectBlockList();
          if (block.length > 0) frontmatter.arguments = block;
        }
        break;
      }
      case 'effort':
        if (value) frontmatter.effort = value;
        break;
      case 'agent':
        if (value) frontmatter.agent = value;
        break;
      default:
        break;
    }
  }

  return { frontmatter, body };
}

/**
 * Rewrites 0.x markdown command syntax (`{{args}}`, `!{...}`) into the kernel
 * command syntax (`$ARGUMENTS`, `` !`...` `` / ```` ```! ... ``` ````).
 */
function translateLegacyCommandSyntax(body: string): {
  readonly translated: string;
  readonly changed: boolean;
} {
  let changed = false;
  let step1 = body;
  if (step1.includes('{{args}}')) {
    step1 = step1.replaceAll('{{args}}', () => '$ARGUMENTS');
    changed = true;
  }

  if (!step1.includes('!{')) {
    return { translated: step1, changed };
  }

  let out = '';
  let index = 0;
  while (index < step1.length) {
    const startIndex = step1.indexOf('!{', index);
    if (startIndex === -1) {
      out += step1.slice(index);
      break;
    }
    out += step1.slice(index, startIndex);

    let cursor = startIndex + 2;
    let braceCount = 1;
    let closeIndex = -1;
    while (cursor < step1.length) {
      const ch = step1[cursor];
      if (ch === '{') {
        braceCount++;
      } else if (ch === '}') {
        braceCount--;
        if (braceCount === 0) {
          closeIndex = cursor;
          break;
        }
      }
      cursor++;
    }

    if (closeIndex === -1) {
      out += step1.slice(startIndex);
      break;
    }

    const command = step1.slice(startIndex + 2, closeIndex).trim();
    if (!command) {
      out += step1.slice(startIndex, closeIndex + 1);
      index = closeIndex + 1;
      continue;
    }

    changed = true;
    const prevChar = out.length > 0 ? out[out.length - 1]! : '';
    const canUseInline =
      !command.includes('\n') &&
      !command.includes('\r') &&
      !command.includes('`') &&
      (prevChar === '' || /\s/.test(prevChar));
    if (canUseInline) {
      out += `!\`${command}\``;
    } else {
      out += `\`\`\`!\n${command}\n\`\`\``;
    }
    index = closeIndex + 1;
  }

  return { translated: out, changed };
}

function findMarkdownFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    try {
      const stat = statSync(full);
      if (stat.isDirectory()) {
        results.push(...findMarkdownFiles(full));
      } else if (entry.endsWith('.md')) {
        results.push(full);
      }
    } catch {
      // Skip unreadable entries.
    }
  }
  return results;
}

function isSkillMarkdownFile(filePath: string): boolean {
  return /^skill\.md$/i.test(basename(filePath));
}

function filterSkillCollapsingMarkdownFiles(
  files: readonly string[],
): string[] {
  const byDir = new Map<string, string[]>();
  for (const file of files) {
    const dir = dirname(file);
    const bucket = byDir.get(dir);
    if (bucket) bucket.push(file);
    else byDir.set(dir, [file]);
  }
  const out: string[] = [];
  for (const dirFiles of byDir.values()) {
    const skill = dirFiles.find(isSkillMarkdownFile);
    if (skill) out.push(skill);
    else out.push(...dirFiles);
  }
  return out;
}

function translateCommandFileToMetadata(
  filePath: string,
): CommandMetadata | undefined {
  let raw: string;
  try {
    raw = stripBom(readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
  const { frontmatter, body } = parseSimpleCommandFrontmatter(raw);
  const { translated, changed } = translateLegacyCommandSyntax(body);
  if (!changed) return undefined;
  const content = translated.trim();
  if (!content) return undefined;
  return {
    content,
    ...(frontmatter.description
      ? { description: frontmatter.description }
      : {}),
    ...(frontmatter.argumentHint
      ? { argumentHint: frontmatter.argumentHint }
      : {}),
    ...(frontmatter.model ? { model: frontmatter.model } : {}),
    ...(frontmatter.allowedTools
      ? { allowedTools: frontmatter.allowedTools }
      : {}),
    ...(frontmatter.context ? { context: frontmatter.context } : {}),
    ...(frontmatter.arguments ? { arguments: frontmatter.arguments } : {}),
    ...(frontmatter.effort ? { effort: frontmatter.effort } : {}),
    ...(frontmatter.agent ? { agent: frontmatter.agent } : {}),
  };
}

function translateLegacyCommandsInDirectory(
  dir: string,
  pluginName: string,
  metadata: Record<string, CommandMetadata>,
): { readonly translatedCount: number; readonly totalCount: number } {
  const files = filterSkillCollapsingMarkdownFiles(findMarkdownFiles(dir));
  let totalCount = 0;
  let translatedCount = 0;
  for (const file of files) {
    const derived = deriveCommandName({
      filePath: file,
      baseDir: dir,
      isSkillFile: isSkillMarkdownFile(file),
      pluginName,
    });
    if (!derived) continue;
    totalCount++;
    if (derived.displayBase in metadata) {
      translatedCount++;
      continue;
    }
    const translated = translateCommandFileToMetadata(file);
    if (translated) {
      metadata[derived.displayBase] = translated;
      translatedCount++;
    }
  }
  return { translatedCount, totalCount };
}

function translateLegacyPluginCommands(plugin: LoadedPlugin): LoadedPlugin {
  if (!plugin.commandsPath && !plugin.commandsPaths?.length) {
    return plugin;
  }
  const metadata: Record<string, CommandMetadata> = {
    ...(plugin.commandsMetadata ?? {}),
  };
  let anyTranslated = false;
  let nextCommandsPath = plugin.commandsPath;

  if (plugin.commandsPath) {
    const stats = translateLegacyCommandsInDirectory(
      plugin.commandsPath,
      plugin.name,
      metadata,
    );
    if (stats.translatedCount > 0) {
      anyTranslated = true;
      if (stats.translatedCount === stats.totalCount) {
        nextCommandsPath = undefined;
      }
    }
  }

  let nextCommandsPaths = plugin.commandsPaths;
  if (plugin.commandsPaths?.length) {
    const remaining: string[] = [];
    for (const cmdPath of plugin.commandsPaths) {
      try {
        const stat = statSync(cmdPath);
        if (stat.isDirectory()) {
          const stats = translateLegacyCommandsInDirectory(
            cmdPath,
            plugin.name,
            metadata,
          );
          if (stats.translatedCount > 0) {
            anyTranslated = true;
          }
          if (
            stats.totalCount === 0 ||
            stats.translatedCount < stats.totalCount
          ) {
            remaining.push(cmdPath);
          }
        } else if (cmdPath.endsWith('.md')) {
          const leaf = basename(cmdPath, '.md');
          if (leaf && !(leaf in metadata)) {
            const translated = translateCommandFileToMetadata(cmdPath);
            if (translated) {
              metadata[leaf] = translated;
              anyTranslated = true;
              continue;
            }
          }
          remaining.push(cmdPath);
        } else {
          remaining.push(cmdPath);
        }
      } catch {
        remaining.push(cmdPath);
      }
    }
    nextCommandsPaths = remaining.length > 0 ? remaining : undefined;
  }

  if (!anyTranslated) return plugin;
  return {
    ...plugin,
    commandsPath: nextCommandsPath,
    commandsPaths: nextCommandsPaths,
    commandsMetadata: metadata,
  };
}

function projectPathApplies(
  entryProjectPath: string | undefined,
  cwd: string,
): boolean {
  if (!entryProjectPath) return true;
  const entryPath = resolve(entryProjectPath);
  const currentPath = resolve(cwd);
  return (
    currentPath === entryPath || currentPath.startsWith(`${entryPath}${sep}`)
  );
}

function collectActiveNativePluginNames(
  state: InstalledPluginsState,
  cwd: string,
  blockedMarketplaces: ReadonlySet<string>,
): Set<string> {
  const names = new Set<string>();
  for (const [pluginId, installations] of Object.entries(state.plugins)) {
    const { name, marketplace } = parsePluginIdentifier(pluginId);
    if (marketplace && blockedMarketplaces.has(marketplace.toLowerCase())) {
      continue;
    }
    const applicable = installations.some((entry) => {
      if (entry.scope === 'managed') return false;
      if (entry.scope === 'project' || entry.scope === 'local') {
        return projectPathApplies(entry.projectPath, cwd);
      }
      return true;
    });
    if (applicable) {
      names.add(name);
    }
  }
  return names;
}

function enrichPluginFromExtensionManifest(
  plugin: LoadedPlugin,
  extDir: string,
  workspaceDir: string,
  manifest: LegacyExtensionManifest | undefined,
  disabledMcpServers: ReadonlySet<string> | undefined,
): LoadedPlugin {
  let next: LoadedPlugin = plugin;
  let warnings: PluginError[] = next.warnings ? [...next.warnings] : [];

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
    if (manifest.skillStatesInvalid) {
      warnings.push({
        type: 'manifest-validation-error',
        source: EXTENSION_SOURCE,
        plugin: next.name,
        manifestPath: join(extDir, EXTENSION_MANIFEST_FILENAME),
        validationErrors: [
          '"skillStates" must be an object of boolean values.',
        ],
      });
    }
    if (manifest.settings) {
      next = {
        ...next,
        settings: { ...(next.settings ?? {}), ...manifest.settings },
      };
    }
  }

  // Hydrate convention-loaded hooks and load manifest-declared or bare legacy hooks.
  if (next.hooksConfig) {
    next = {
      ...next,
      hooksConfig: substituteExtensionVars(
        next.hooksConfig,
        extDir,
        workspaceDir,
      ) as PluginHooksConfig,
    };
  }
  if (manifest?.hooks !== undefined) {
    const manifestHooks = resolveLegacyManifestHooks(
      manifest.hooks,
      extDir,
      workspaceDir,
      next.name,
      warnings,
    );
    if (manifestHooks) {
      next = {
        ...next,
        hooksConfig: mergeHooksConfigs(next.hooksConfig, manifestHooks),
      };
    }
  } else if (!next.hooksConfig) {
    const bareHooksPath = join(extDir, 'hooks', 'hooks.json');
    if (existsSync(bareHooksPath)) {
      const bareWarnings: PluginError[] = [];
      const bareHooks = loadLegacyHooksFile(
        bareHooksPath,
        extDir,
        workspaceDir,
        next.name,
        bareWarnings,
      );
      if (bareHooks) {
        next = { ...next, hooksConfig: bareHooks };
        warnings = warnings.filter(
          (w) =>
            !(w.type === 'hook-load-failed' && w.hookPath === bareHooksPath),
        );
      }
    }
  }

  // Manifest-declared resource paths (commands, skills, agents, workflows).
  if (manifest) {
    const commandsPaths = resolveDeclaredResourcePaths(
      extDir,
      next.name,
      manifest.commands,
      'commands',
      next.commandsPath,
      next.commandsPaths,
      warnings,
    );
    const skillsPaths = resolveDeclaredResourcePaths(
      extDir,
      next.name,
      manifest.skills,
      'skills',
      next.skillsPath,
      next.skillsPaths,
      warnings,
    );
    const agentsPaths = resolveDeclaredResourcePaths(
      extDir,
      next.name,
      manifest.agents,
      'agents',
      next.agentsPath,
      next.agentsPaths,
      warnings,
    );
    const workflowsPaths = resolveDeclaredResourcePaths(
      extDir,
      next.name,
      manifest.workflows,
      'workflows',
      next.workflowsPath,
      next.workflowsPaths,
      warnings,
    );
    next = {
      ...next,
      ...(commandsPaths ? { commandsPaths } : {}),
      ...(skillsPaths ? { skillsPaths } : {}),
      ...(agentsPaths ? { agentsPaths } : {}),
      ...(workflowsPaths ? { workflowsPaths } : {}),
    };
  }

  // Apply 0.x per-skill default-off states.
  next = applySkillStatesFilter(next, manifest?.skillStates);

  // Merge validated inline mcpServers and apply per-extension disabled preferences.
  const mergedServers: Record<string, MCPServerConfig> = {
    ...(next.mcpServers ?? {}),
  };
  let mcpChanged = false;
  if (manifest?.mcpServers) {
    for (const [serverName, rawConfig] of Object.entries(manifest.mcpServers)) {
      if (serverName in mergedServers) continue;
      const hydrated = substituteExtensionVars(rawConfig, extDir, workspaceDir);
      const validationError = validateLegacyMcpServerConfig(hydrated);
      if (validationError) {
        warnings.push({
          type: 'mcp-config-invalid',
          source: EXTENSION_SOURCE,
          plugin: next.name,
          serverName,
          validationError,
        });
        continue;
      }
      mergedServers[serverName] = hydrated as MCPServerConfig;
      mcpChanged = true;
    }
  }
  if (disabledMcpServers && disabledMcpServers.size > 0) {
    for (const serverName of disabledMcpServers) {
      if (serverName in mergedServers) {
        delete mergedServers[serverName];
        mcpChanged = true;
      }
    }
  }
  if (mcpChanged) {
    next = {
      ...next,
      mcpServers:
        Object.keys(mergedServers).length > 0 ? mergedServers : undefined,
    };
  }

  // Map context files into rulesPaths, defaulting to QWEN.md + AGENTS.md.
  const explicitContextFiles = readStringOrStringArray(
    manifest?.contextFileName,
  );
  const candidateContextFiles = explicitContextFiles ?? DEFAULT_CONTEXT_FILES;
  const extraRules: string[] = [];
  for (const file of candidateContextFiles) {
    const resolved = resolveContainedPath(extDir, file, 'file');
    if (!resolved.ok) continue;
    if (!RULE_FILE_EXT_RE.test(resolved.path)) {
      warnings.push({
        type: 'component-load-failed',
        source: EXTENSION_SOURCE,
        plugin: next.name,
        component: 'rules',
        path: resolved.path,
        reason:
          'Legacy contextFileName must end in lowercase .md or .mdc to be loaded as a rule',
      });
      continue;
    }
    extraRules.push(resolved.path);
  }
  if (extraRules.length > 0) {
    const existing = next.rulesPaths ?? [];
    const deduped = [...existing];
    for (const file of extraRules) {
      if (!deduped.includes(file)) deduped.push(file);
    }
    next = { ...next, rulesPaths: deduped };
  }

  // Translate 0.x markdown command syntax ({{args}}, !{...}) into kernel syntax.
  next = translateLegacyPluginCommands(next);

  return {
    ...next,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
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

  override buildRuntimeItems(
    options: BuildPluginRuntimeItemsOptions,
  ): PluginRuntimeItem[] {
    return super.buildRuntimeItems(options).map((item) => {
      if (item.type === 'plugin' && item.plugin.source === EXTENSION_SOURCE) {
        return {
          ...item,
          pendingRemoval: false,
          needsReload: false,
          canToggle: false,
          installScope: 'user',
        };
      }
      return item;
    });
  }

  protected override getDisableAllCandidates(
    plugins: readonly LoadedPlugin[],
    state: InstalledPluginsState,
  ): { pluginIds: string[]; skippedLocked: number } {
    return super.getDisableAllCandidates(
      plugins.filter((plugin) => plugin.source !== EXTENSION_SOURCE),
      state,
    );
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

    const errors: PluginError[] = [];
    const enablementResult = readEnablementMap(extensionsDir, errors);
    if (!enablementResult.ok) {
      return { plugins: [], errors, claimedNames: new Set() };
    }

    const nativePluginNames = collectActiveNativePluginNames(
      state,
      this.host.cwd,
      options.blockedMarketplaces,
    );
    const disabledMcpMap = readDisabledMcpServers(extensionsDir);
    const plugins: LoadedPlugin[] = [];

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

      const resolvedExtDir = resolveExtensionRoot(extDir, entry.name, errors);
      if (!resolvedExtDir) continue;
      if (!(await looksLikeLegacyExtension(resolvedExtDir))) continue;

      const manifestResult = readExtensionManifest(
        resolvedExtDir,
        entry.name,
        errors,
      );
      if (!manifestResult.ok) continue;
      const manifest = manifestResult.manifest;
      const name = manifest?.name || entry.name;
      if (nativePluginNames.has(name)) continue;

      const disabledBySettings =
        options.disabledIds.has(name) ||
        options.disabledIds.has(`${name}@${EXTENSION_SOURCE}`);
      const enabled =
        !disabledBySettings &&
        isEnabledForWorkspace(
          enablementResult.map,
          enablementResult.corruptEntries,
          name,
          this.host.cwd,
        );

      if (options.purpose === 'session' && !enabled) {
        continue;
      }

      const loaded = await loadPluginFromDirectory(
        resolvedExtDir,
        EXTENSION_SOURCE,
        EXTENSION_SOURCE,
        { nameOverride: name, enabled },
      );
      if (loaded.ok) {
        plugins.push(
          enrichPluginFromExtensionManifest(
            loaded.plugin,
            resolvedExtDir,
            this.host.cwd,
            manifest,
            disabledMcpMap.get(name),
          ),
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
