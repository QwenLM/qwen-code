/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type { Config, SkillConfig } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/storage';
import { openNoFollow } from '@qwen-code/qwen-code-core/noFollowOpen';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import {
  buildSkillLlmContent,
  collectAvailableSkillEntries,
} from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import { parseSkillContent } from '@qwen-code/qwen-code-core/skills/skill-load.js';
import { scanForSecrets } from '@qwen-code/qwen-code-core/memory/secret-scanner.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  listTrustedMemoryMarkdownFiles,
  resolveTrustedMemoryFile,
} from '@qwen-code/qwen-code-core/memory/trusted-memory-filesystem.js';
import { parseAutoMemoryTopicDocument } from '@qwen-code/qwen-code-core/memory/structured-scan.js';
import { estimateContextTextTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  CONTEXT_PREVIEW_SCHEMA_VERSION,
  parseContextPreviewRequestParams,
  type ServeContextPreviewAutoMemoryPayload,
  type ServeContextPreviewMemoryEntrySummary,
  type ServeContextPreviewMemoryScope,
  type ServeContextPreviewParameterField,
  type ServeContextPreviewSelectedMemoryEntry,
  type ServeContextPreviewSkillPayload,
  type ServeContextPreviewToolPayload,
  type ServeSessionContextPreviewRequest,
  type ServeSessionContextPreviewStatus,
} from '@qwen-code/acp-bridge/status';

export const MAX_PREVIEW_TEXT_BYTES = 128 * 1024;

export class ContextPreviewNotFoundError extends Error {
  readonly errorKind = 'context_preview_not_found' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ContextPreviewNotFoundError';
  }
}

export interface ContextPreviewCollectOptions {
  /**
   * Trust bit resolved by the owning daemon runtime. Intersected with
   * `config.isTrustedFolder()` so neither layer can relax trust checks.
   */
  trusted?: boolean;
}

/**
 * Truncates UTF-8 text to at most `maxBytes` bytes without splitting a
 * multi-byte code point or UTF-16 surrogate pair.
 */
export function truncatePreviewUtf8(
  text: string,
  maxBytes = MAX_PREVIEW_TEXT_BYTES,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  // Back off continuation bytes (10xxxxxx) so UTF-8 decoding never produces U+FFFD.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

export function hasDetectedSecrets(text: string): boolean {
  if (!text) return false;
  return scanForSecrets(text).length > 0;
}

export async function readBoundedNoFollowUtf8(
  filePath: string,
  maxBytes = MAX_PREVIEW_TEXT_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  const handle = await openNoFollow(filePath);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      const err = new Error(
        'Target is not a regular file',
      ) as NodeJS.ErrnoException;
      err.code = 'EINVAL';
      throw err;
    }
    const readSize = Math.min(stat.size, maxBytes + 1);
    const buffer = Buffer.allocUnsafe(readSize);
    let offset = 0;
    while (offset < readSize) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        readSize - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const truncated = offset > maxBytes || stat.size > maxBytes;
    let sliceEnd = Math.min(offset, maxBytes);
    if (truncated) {
      while (sliceEnd > 0 && (buffer[sliceEnd] & 0xc0) === 0x80) {
        sliceEnd -= 1;
      }
    }
    return {
      text: buffer.subarray(0, sliceEnd).toString('utf8'),
      truncated,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join('/');
}

async function resolveRealIfExists(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

function getEffectiveTrust(
  config: Config,
  options: ContextPreviewCollectOptions,
): boolean {
  const configTrusted =
    typeof config.isTrustedFolder === 'function'
      ? config.isTrustedFolder() !== false
      : true;
  return (options.trusted ?? true) && configTrusted;
}

async function resolveAllowedSkillRoots(
  config: Config,
  skill: SkillConfig,
): Promise<{ roots: string[]; labelFor: (realFile: string) => string }> {
  const skillManager = config.getSkillManager?.();
  if (skill.level === 'project') {
    const projectRoot = config.getProjectRoot();
    const baseDirs = skillManager?.getSkillsBaseDirs?.('project');
    const candidates =
      baseDirs && baseDirs.length > 0
        ? baseDirs
        : [path.join(projectRoot, '.qwen', 'skills')];
    const resolvedRoots = (
      await Promise.all(candidates.map(resolveRealIfExists))
    ).filter((r): r is string => r !== null);
    const realProjectRoot =
      (await resolveRealIfExists(projectRoot)) ?? path.resolve(projectRoot);
    return {
      roots: resolvedRoots,
      labelFor: (realFile) => toPosixRelative(realProjectRoot, realFile),
    };
  }

  if (skill.level === 'user') {
    const userBaseDirs = skillManager?.getSkillsBaseDirs?.('user') ?? [
      path.join(Storage.getGlobalQwenDir(), 'skills'),
    ];
    const resolvedRoots = (
      await Promise.all(userBaseDirs.map(resolveRealIfExists))
    ).filter((r): r is string => r !== null);
    return {
      roots: resolvedRoots,
      labelFor: (realFile) => {
        for (const root of resolvedRoots) {
          if (isSubpath(root, realFile)) {
            const parentName = path.basename(path.dirname(root));
            const dirName = path.basename(root);
            return `~/${parentName}/${dirName}/${toPosixRelative(root, realFile)}`;
          }
        }
        return `~/.qwen/skills/${path.basename(realFile)}`;
      },
    };
  }

  if (skill.level === 'extension') {
    const extensions = config.getActiveExtensions?.() ?? [];
    const ext = extensions.find(
      (candidate) =>
        candidate.name === skill.extensionName ||
        candidate.skills?.some((s) => s.filePath === skill.filePath),
    );
    const extRoots: string[] = [];
    if (ext?.path) {
      const realExtRoot = await resolveRealIfExists(ext.path);
      if (realExtRoot) extRoots.push(realExtRoot);
    }
    const extPrefix = skill.extensionName ?? ext?.name ?? 'extension';
    return {
      roots: extRoots,
      labelFor: (realFile) => {
        for (const root of extRoots) {
          if (isSubpath(root, realFile)) {
            return `${extPrefix}/${toPosixRelative(root, realFile)}`;
          }
        }
        return `${extPrefix}/${path.basename(realFile)}`;
      },
    };
  }

  return { roots: [], labelFor: () => path.basename(skill.filePath) };
}

async function collectSkillPreview(
  config: Config,
  name: string,
  effectiveTrusted: boolean,
): Promise<ServeContextPreviewSkillPayload> {
  const toolRegistry = config.getToolRegistry?.();
  const skillTool = toolRegistry?.getTool(ToolNames.SKILL);
  const loadedContentNames: ReadonlyMap<string, string> =
    skillTool && 'getLoadedSkillContentNames' in skillTool
      ? (
          skillTool as {
            getLoadedSkillContentNames(): ReadonlyMap<string, string>;
          }
        ).getLoadedSkillContentNames()
      : new Map();

  const loadedContents: string[] = [];
  for (const [content, loadedName] of loadedContentNames) {
    if (loadedName === name) {
      loadedContents.push(content);
    }
  }
  const loaded = loadedContents.length > 0;
  const loadedRaw = loaded ? loadedContents.join('\n\n') : undefined;
  const bodyTokens = loaded
    ? loadedContents.reduce(
        (sum, content) => sum + estimateContextTextTokens(content),
        0,
      )
    : undefined;

  const skillManager = config.getSkillManager?.();
  const skillConfigs = skillManager ? await skillManager.listSkills() : [];
  const available = skillManager
    ? await collectAvailableSkillEntries(skillManager, config).catch(() => null)
    : null;
  const availableEntry =
    available?.entries.find((entry) => entry.name === name) ??
    available?.entries.find(
      (entry) => entry.name.toLowerCase() === name.toLowerCase(),
    );
  const skillConfig = skillConfigs.find((skill) => skill.name === name);
  const isEnabledSkill =
    skillConfig !== undefined &&
    (typeof config.isSkillEnabled === 'function'
      ? config.isSkillEnabled(skillConfig)
      : true);

  if (!loaded && !availableEntry && !isEnabledSkill) {
    throw new ContextPreviewNotFoundError(
      `Skill "${name}" is not available in this session.`,
    );
  }

  const rawDesc = availableEntry?.description ?? skillConfig?.description ?? '';
  const rawWhenToUse =
    availableEntry?.whenToUse ?? skillConfig?.whenToUse ?? undefined;
  const descriptionSafe =
    rawDesc && !hasDetectedSecrets(rawDesc) ? rawDesc : '';
  const whenToUseSafe =
    rawWhenToUse && !hasDetectedSecrets(rawWhenToUse)
      ? rawWhenToUse
      : undefined;

  const description =
    descriptionSafe || whenToUseSafe
      ? {
          text: descriptionSafe,
          ...(whenToUseSafe ? { whenToUse: whenToUseSafe } : {}),
          evidence: 'description_only' as const,
        }
      : undefined;

  let loadedBody: ServeContextPreviewSkillPayload['loadedBody'];
  if (loadedRaw !== undefined) {
    if (hasDetectedSecrets(loadedRaw)) {
      loadedBody = {
        truncated: false,
        redacted: true,
        evidence: 'unavailable',
        unavailableReason: 'secret_redacted',
        bodyTokens,
      };
    } else {
      const { text, truncated } = truncatePreviewUtf8(loadedRaw);
      loadedBody = {
        content: text,
        truncated,
        evidence: 'loaded_snapshot',
        bodyTokens,
      };
    }
  }

  let currentSource: ServeContextPreviewSkillPayload['currentSource'];
  if (!skillConfig) {
    currentSource = {
      allowed: false,
      evidence: 'unavailable',
      reason: 'command_source_unavailable',
    };
  } else if (skillConfig.level === 'bundled') {
    currentSource = {
      allowed: false,
      evidence: 'unavailable',
      reason: 'protected_instruction',
    };
  } else if (
    (skillConfig.level === 'project' ||
      (skillConfig.level === 'extension' &&
        isSubpath(config.getProjectRoot(), skillConfig.filePath))) &&
    !effectiveTrusted
  ) {
    currentSource = {
      allowed: false,
      evidence: 'unavailable',
      reason: 'untrusted_workspace',
    };
  } else {
    currentSource = await readAllowedSkillCurrentSource(
      config,
      skillConfig,
      loadedContents,
      loadedBody,
    );
  }

  return {
    kind: 'skill',
    name,
    loaded,
    ...(skillConfig?.level ? { level: skillConfig.level } : {}),
    ...(skillConfig?.extensionName
      ? { extensionName: skillConfig.extensionName }
      : {}),
    ...(description ? { description } : {}),
    ...(loadedBody ? { loadedBody } : {}),
    currentSource,
  };
}

async function readAllowedSkillCurrentSource(
  config: Config,
  skillConfig: SkillConfig,
  loadedContents: readonly string[],
  loadedBody: ServeContextPreviewSkillPayload['loadedBody'],
): Promise<ServeContextPreviewSkillPayload['currentSource']> {
  const { roots, labelFor } = await resolveAllowedSkillRoots(
    config,
    skillConfig,
  );
  if (roots.length === 0) {
    return {
      allowed: false,
      evidence: 'unavailable',
      reason: 'outside_allowed_root',
    };
  }

  let stat;
  try {
    stat = await fs.lstat(skillConfig.filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      allowed: false,
      evidence: 'unavailable',
      reason: code === 'ENOENT' ? 'not_found' : 'read_error',
    };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return {
      allowed: false,
      evidence: 'unavailable',
      reason: 'outside_allowed_root',
    };
  }

  const realFilePath = await resolveRealIfExists(skillConfig.filePath);
  if (!realFilePath || !roots.some((root) => isSubpath(root, realFilePath))) {
    return {
      allowed: false,
      evidence: 'unavailable',
      reason: 'outside_allowed_root',
    };
  }

  let readResult: { text: string; truncated: boolean };
  try {
    readResult = await readBoundedNoFollowUtf8(realFilePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      allowed: false,
      evidence: 'unavailable',
      reason:
        code === 'ENOENT'
          ? 'not_found'
          : code === 'ELOOP'
            ? 'outside_allowed_root'
            : 'read_error',
    };
  }

  if (hasDetectedSecrets(readResult.text)) {
    return {
      allowed: false,
      evidence: 'unavailable',
      reason: 'secret_redacted',
    };
  }

  let differsFromLoaded: boolean | undefined;
  if (loadedContents.length > 0 && loadedBody && !loadedBody.redacted) {
    if (readResult.truncated) {
      differsFromLoaded = true;
    } else {
      try {
        const parsed = parseSkillContent(readResult.text, skillConfig.filePath);
        const currentLlmContent = buildSkillLlmContent(
          path.dirname(skillConfig.filePath),
          parsed.body,
          parsed,
          config,
        );
        differsFromLoaded = !loadedContents.includes(currentLlmContent);
      } catch {
        differsFromLoaded = true;
      }
    }
    loadedBody.differsFromCurrentSource = differsFromLoaded;
  }

  return {
    allowed: true,
    evidence: 'current_source',
    content: readResult.text,
    truncated: readResult.truncated,
    displayPath: labelFor(realFilePath),
    ...(differsFromLoaded !== undefined ? { differsFromLoaded } : {}),
  };
}

function formatSchemaType(prop: Record<string, unknown>): string {
  const rawType = prop['type'];
  if (typeof rawType === 'string') {
    const normalized = rawType.toLowerCase();
    if (normalized === 'array') {
      const items = prop['items'];
      if (items && typeof items === 'object' && !Array.isArray(items)) {
        return `array<${formatSchemaType(items as Record<string, unknown>)}>`;
      }
    }
    return normalized;
  }
  if (Array.isArray(rawType)) {
    return rawType.map((t) => String(t).toLowerCase()).join(' | ');
  }
  const union = prop['anyOf'] ?? prop['oneOf'];
  if (Array.isArray(union) && union.length > 0) {
    return union
      .map((branch) =>
        branch && typeof branch === 'object' && !Array.isArray(branch)
          ? formatSchemaType(branch as Record<string, unknown>)
          : 'unknown',
      )
      .join(' | ');
  }
  if (Array.isArray(prop['enum'])) return 'enum';
  return 'unknown';
}

function extractParameterFields(
  schema: Record<string, unknown> | null,
): ServeContextPreviewParameterField[] {
  if (!schema) return [];
  const props = schema['properties'];
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    return [];
  }
  const requiredSet = new Set(
    Array.isArray(schema['required'])
      ? schema['required'].filter((v): v is string => typeof v === 'string')
      : [],
  );
  const fields: ServeContextPreviewParameterField[] = [];
  for (const [paramName, rawProp] of Object.entries(
    props as Record<string, unknown>,
  )) {
    const prop =
      rawProp && typeof rawProp === 'object' && !Array.isArray(rawProp)
        ? (rawProp as Record<string, unknown>)
        : {};
    const description =
      typeof prop['description'] === 'string' && prop['description'].length > 0
        ? prop['description']
        : undefined;
    const enumValues = Array.isArray(prop['enum'])
      ? prop['enum'].map((v) => String(v))
      : undefined;
    const defaultValue =
      prop['default'] !== undefined
        ? JSON.stringify(prop['default'])
        : undefined;
    fields.push({
      name: paramName,
      type: formatSchemaType(prop),
      required: requiredSet.has(paramName),
      ...(description ? { description } : {}),
      ...(enumValues && enumValues.length > 0 ? { enumValues } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    });
  }
  // Required parameters first, preserving declaration order within each bucket.
  fields.sort((a, b) => Number(b.required) - Number(a.required));
  return fields;
}

function collectToolPreview(
  config: Config,
  kind: 'builtin_tool' | 'mcp_tool',
  name: string,
): ServeContextPreviewToolPayload {
  const toolRegistry = config.getToolRegistry?.();
  if (!toolRegistry) {
    throw new ContextPreviewNotFoundError(`Tool "${name}" is not available.`);
  }
  const allTools = toolRegistry.getAllTools();
  const tool = allTools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new ContextPreviewNotFoundError(
      `Tool "${name}" is not registered in this session.`,
    );
  }
  const isMcp = tool instanceof DiscoveredMCPTool;
  if ((kind === 'mcp_tool') !== isMcp) {
    throw new ContextPreviewNotFoundError(
      `Tool "${name}" does not belong to category "${kind}".`,
    );
  }

  const declarations = toolRegistry.getFunctionDeclarations?.() ?? [];
  const decl = declarations.find((d) => d.name === tool.name);
  const rawDescription = decl?.description ?? tool.description ?? '';
  const rawSchemaCandidate =
    decl?.parametersJsonSchema ??
    decl?.parameters ??
    tool.schema?.parametersJsonSchema ??
    tool.schema?.parameters;
  const schemaObj =
    rawSchemaCandidate &&
    typeof rawSchemaCandidate === 'object' &&
    !Array.isArray(rawSchemaCandidate)
      ? (rawSchemaCandidate as Record<string, unknown>)
      : null;

  const parameters = extractParameterFields(schemaObj);
  let boundedSchema: Record<string, unknown> | null = schemaObj;
  let rawSchemaTruncated = false;
  if (schemaObj) {
    try {
      const serialized = JSON.stringify(schemaObj);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_PREVIEW_TEXT_BYTES) {
        boundedSchema = null;
        rawSchemaTruncated = true;
      }
    } catch {
      boundedSchema = null;
      rawSchemaTruncated = true;
    }
  }

  return {
    kind,
    name: tool.name,
    ...(tool.displayName && tool.displayName !== tool.name
      ? { displayName: tool.displayName }
      : {}),
    evidence: 'declared_schema',
    ...(isMcp
      ? {
          serverName: tool.serverName,
          serverToolName: tool.serverToolName,
        }
      : {}),
    description: truncatePreviewUtf8(rawDescription).text,
    parameters,
    rawSchema: boundedSchema,
    ...(rawSchemaTruncated ? { rawSchemaTruncated: true } : {}),
    declaredToModel: Boolean(decl),
  };
}

async function parseInjectedCatalogEntriesByScope(
  catalogText: string,
  scopeRoots: ReadonlyMap<ServeContextPreviewMemoryScope, string>,
): Promise<ReadonlyMap<ServeContextPreviewMemoryScope, ReadonlySet<string>>> {
  const result = new Map<ServeContextPreviewMemoryScope, Set<string>>();
  if (!catalogText) return result;

  const normalizedRoots = new Map<string, ServeContextPreviewMemoryScope>();
  for (const [scope, root] of scopeRoots) {
    normalizedRoots.set(
      path.join(path.resolve(root), AUTO_MEMORY_INDEX_FILENAME),
      scope,
    );
    const realRoot = await resolveRealIfExists(root);
    if (realRoot) {
      normalizedRoots.set(
        path.join(realRoot, AUTO_MEMORY_INDEX_FILENAME),
        scope,
      );
    }
  }

  let currentScope: ServeContextPreviewMemoryScope | undefined;
  const linkRe = /\]\(([^)\s]+)\)/g;
  for (const line of catalogText.split(/\r?\n/)) {
    const headingMatch = line.match(/^##\s+(.+?)\s*$/);
    if (headingMatch) {
      const headingRaw = headingMatch[1].trim();
      const headingResolved = path.resolve(headingRaw);
      const headingDirReal = await resolveRealIfExists(
        path.dirname(headingResolved),
      );
      currentScope =
        normalizedRoots.get(headingResolved) ??
        (headingDirReal
          ? normalizedRoots.get(
              path.join(headingDirReal, path.basename(headingResolved)),
            )
          : undefined);
      continue;
    }
    if (!currentScope) continue;
    linkRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = linkRe.exec(line)) !== null) {
      const rel = match[1].replace(/^\.\//, '');
      if (!rel || rel.includes('..')) continue;
      let set = result.get(currentScope);
      if (!set) {
        set = new Set<string>();
        result.set(currentScope, set);
      }
      set.add(rel);
    }
  }
  return result;
}

async function collectAutoMemoryPreview(
  config: Config,
  requestedScope: ServeContextPreviewMemoryScope | undefined,
  requestedEntry: string | undefined,
  effectiveTrusted: boolean,
): Promise<ServeContextPreviewAutoMemoryPayload> {
  const enabled =
    typeof config.getManagedAutoMemoryEnabled === 'function'
      ? config.getManagedAutoMemoryEnabled()
      : true;
  const recallModeRaw =
    typeof config.getMemoryRecallMode === 'function'
      ? config.getMemoryRecallMode()
      : undefined;
  const recallMode: ServeContextPreviewAutoMemoryPayload['recallMode'] =
    !enabled
      ? 'disabled'
      : recallModeRaw === 'legacy' || recallModeRaw === 'structured'
        ? recallModeRaw
        : 'unknown';

  if (recallMode === 'disabled') {
    return {
      kind: 'auto_memory',
      recallMode: 'disabled',
      protectedInstructionsOmitted: true,
      catalogEvidence: 'unavailable',
      entries: [],
      redactedCount: 0,
      ...(requestedScope && requestedEntry
        ? {
            selectedEntry: {
              scope: requestedScope,
              entryId: requestedEntry,
              title: requestedEntry,
              evidence: 'unavailable',
              inInjectedCatalog: false,
              unavailableReason: 'not_found',
            },
          }
        : {}),
    };
  }

  const projectRoot = config.getProjectRoot();
  const owner =
    typeof config.getProjectMemoryOwner === 'function'
      ? config.getProjectMemoryOwner()
      : undefined;
  const teamEnabled =
    effectiveTrusted &&
    (typeof config.getTeamMemoryEnabled === 'function'
      ? config.getTeamMemoryEnabled()
      : true);

  const scopeRoots = new Map<
    ServeContextPreviewMemoryScope,
    { root: string; anchor: string }
  >();
  const projectMemRoot = getAutoMemoryRoot(projectRoot, owner);
  const projectMemIsRepoLocal = isSubpath(projectRoot, projectMemRoot);
  if (!projectMemIsRepoLocal || effectiveTrusted) {
    scopeRoots.set('project', {
      root: projectMemRoot,
      anchor: getMemoryRootTrustedAnchor(projectMemRoot, owner),
    });
  }
  const userMemRoot = getUserAutoMemoryRoot();
  scopeRoots.set('user', {
    root: userMemRoot,
    anchor: getMemoryRootTrustedAnchor(userMemRoot, owner),
  });
  if (teamEnabled) {
    const teamMemRoot = getTeamAutoMemoryRoot(projectRoot);
    scopeRoots.set('team', {
      root: teamMemRoot,
      anchor: getMemoryRootTrustedAnchor(teamMemRoot, owner),
    });
  }

  // Intentionally reads ONLY the public catalog (`getAutoMemoryContext()`),
  // NEVER `getAutoMemoryPrompt()` (protected internal memory instructions).
  const injectedCatalogText = config.getAutoMemoryContext?.() ?? '';
  const injectedByScope = await parseInjectedCatalogEntriesByScope(
    injectedCatalogText,
    new Map([...scopeRoots.entries()].map(([s, info]) => [s, info.root])),
  );

  const entries: ServeContextPreviewMemoryEntrySummary[] = [];
  let redactedCount = 0;
  const whitelistedFilesByScope = new Map<
    ServeContextPreviewMemoryScope,
    Map<string, { filePath: string; relativePath: string }>
  >();

  for (const [scope, { root, anchor }] of scopeRoots) {
    const trustedFiles = await listTrustedMemoryMarkdownFiles(
      root,
      anchor,
      AUTO_MEMORY_INDEX_FILENAME,
    ).catch(() => []);
    const whitelistMap = new Map<
      string,
      { filePath: string; relativePath: string }
    >();
    whitelistedFilesByScope.set(scope, whitelistMap);
    const injectedSet = injectedByScope.get(scope);

    for (const file of trustedFiles) {
      if (file.relativePath === AUTO_MEMORY_INDEX_FILENAME) continue;
      whitelistMap.set(file.relativePath, {
        filePath: file.resolvedPath,
        relativePath: file.relativePath,
      });

      let raw: string;
      try {
        raw = (await readBoundedNoFollowUtf8(file.resolvedPath)).text;
      } catch {
        continue;
      }
      if (hasDetectedSecrets(raw)) {
        redactedCount += 1;
        continue;
      }

      const parsed = parseAutoMemoryTopicDocument(
        file.resolvedPath,
        raw,
        0,
        file.relativePath,
        scope,
      );
      const title = parsed?.title ?? file.relativePath;
      const description = parsed?.description || undefined;
      if (
        hasDetectedSecrets(title) ||
        (description && hasDetectedSecrets(description))
      ) {
        redactedCount += 1;
        continue;
      }

      entries.push({
        scope,
        entryId: file.relativePath,
        title,
        ...(description ? { description } : {}),
        ...(parsed?.type ? { type: parsed.type } : {}),
        ...(parsed?.category ? { category: parsed.category } : {}),
        inInjectedCatalog: Boolean(injectedSet?.has(file.relativePath)),
        previewable: true,
      });
    }
  }

  let selectedEntry: ServeContextPreviewSelectedMemoryEntry | undefined;
  if (requestedScope && requestedEntry) {
    const inInjectedCatalog = Boolean(
      injectedByScope.get(requestedScope)?.has(requestedEntry),
    );
    if (
      (requestedScope === 'team' ||
        (requestedScope === 'project' && projectMemIsRepoLocal)) &&
      !effectiveTrusted
    ) {
      selectedEntry = {
        scope: requestedScope,
        entryId: requestedEntry,
        title: requestedEntry,
        evidence: 'unavailable',
        inInjectedCatalog: false,
        unavailableReason: 'untrusted_workspace',
      };
    } else {
      const rootInfo = scopeRoots.get(requestedScope);
      const whitelist = whitelistedFilesByScope.get(requestedScope);
      const matched = whitelist?.get(requestedEntry);
      if (!rootInfo || !matched) {
        selectedEntry = {
          scope: requestedScope,
          entryId: requestedEntry,
          title: requestedEntry,
          evidence: 'unavailable',
          inInjectedCatalog,
          unavailableReason: 'not_found',
        };
      } else {
        const resolved = await resolveTrustedMemoryFile(
          rootInfo.root,
          rootInfo.anchor,
          matched.relativePath,
        ).catch(() => undefined);
        if (!resolved) {
          selectedEntry = {
            scope: requestedScope,
            entryId: requestedEntry,
            title: requestedEntry,
            evidence: 'unavailable',
            inInjectedCatalog,
            unavailableReason: 'outside_allowed_root',
          };
        } else {
          try {
            const read = await readBoundedNoFollowUtf8(resolved);
            if (hasDetectedSecrets(read.text)) {
              selectedEntry = {
                scope: requestedScope,
                entryId: requestedEntry,
                title: requestedEntry,
                evidence: 'unavailable',
                inInjectedCatalog,
                redacted: true,
                unavailableReason: 'secret_redacted',
              };
            } else {
              const parsed = parseAutoMemoryTopicDocument(
                resolved,
                read.text,
                0,
                matched.relativePath,
                requestedScope,
              );
              const bodyText = parsed ? parsed.body : read.text;
              selectedEntry = {
                scope: requestedScope,
                entryId: requestedEntry,
                title: parsed?.title ?? matched.relativePath,
                evidence: 'current_memory_entry',
                inInjectedCatalog,
                content: bodyText,
                truncated: read.truncated,
              };
            }
          } catch {
            selectedEntry = {
              scope: requestedScope,
              entryId: requestedEntry,
              title: requestedEntry,
              evidence: 'unavailable',
              inInjectedCatalog,
              unavailableReason: 'read_error',
            };
          }
        }
      }
    }
  }

  const hasInjectedMatch =
    entries.some((e) => e.inInjectedCatalog) ||
    (recallMode === 'legacy' && injectedCatalogText.trim().length > 0);
  const catalogEvidence: ServeContextPreviewAutoMemoryPayload['catalogEvidence'] =
    hasInjectedMatch
      ? 'injected_catalog'
      : entries.length > 0
        ? 'current_memory_entry'
        : 'unavailable';

  return {
    kind: 'auto_memory',
    recallMode,
    protectedInstructionsOmitted: true,
    catalogEvidence,
    entries,
    redactedCount,
    ...(selectedEntry ? { selectedEntry } : {}),
  };
}

/**
 * Collects one on-demand read-only context item preview for a live session.
 *
 * Extension point for subsequent stacked PRs:
 *   - P1 adds system-segment preview kinds to `ServeSessionContextPreviewRequest`
 *     and handles them in this switch.
 *   - P2 adds per-turn / request-history preview kinds in the same switch.
 */
export async function collectSessionContextPreview(
  config: Config,
  sessionId: string,
  request: ServeSessionContextPreviewRequest,
  options: ContextPreviewCollectOptions = {},
): Promise<ServeSessionContextPreviewStatus> {
  const effectiveTrusted = getEffectiveTrust(config, options);
  const capturedAt = new Date().toISOString();
  const workspaceCwd = config.getWorkingDir?.() ?? config.getProjectRoot();

  switch (request.kind) {
    case 'skill': {
      const preview = await collectSkillPreview(
        config,
        request.name,
        effectiveTrusted,
      );
      return {
        v: CONTEXT_PREVIEW_SCHEMA_VERSION,
        sessionId,
        workspaceCwd,
        capturedAt,
        preview,
      };
    }
    case 'builtin_tool':
    case 'mcp_tool': {
      const preview = collectToolPreview(config, request.kind, request.name);
      return {
        v: CONTEXT_PREVIEW_SCHEMA_VERSION,
        sessionId,
        workspaceCwd,
        capturedAt,
        preview,
      };
    }
    case 'auto_memory': {
      const preview = await collectAutoMemoryPreview(
        config,
        request.scope,
        request.entry,
        effectiveTrusted,
      );
      return {
        v: CONTEXT_PREVIEW_SCHEMA_VERSION,
        sessionId,
        workspaceCwd,
        capturedAt,
        preview,
      };
    }
    default: {
      const _exhaustive: never = request;
      throw new Error(
        `Unsupported context preview request: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

/**
 * ACP `extMethod` adapter for `qwen/status/session/context_preview`.
 * Validates params through the shared whitelist and maps collector errors to
 * structured JSON-RPC errors recognized by `sendBridgeError`.
 */
export async function handleSessionContextPreviewExtMethod(
  config: Config,
  sessionId: string,
  params: Record<string, unknown>,
): Promise<ServeSessionContextPreviewStatus> {
  const parsed = parseContextPreviewRequestParams(params);
  if (!parsed.ok) {
    throw new RequestError(-32602, parsed.error, {
      errorKind: 'invalid_context_preview_request',
    });
  }
  const trusted =
    typeof params['trusted'] === 'boolean' ? params['trusted'] : undefined;
  try {
    return await collectSessionContextPreview(
      config,
      sessionId,
      parsed.request,
      {
        trusted,
      },
    );
  } catch (error) {
    if (error instanceof ContextPreviewNotFoundError) {
      throw new RequestError(-32004, error.message, {
        errorKind: 'context_preview_not_found',
      });
    }
    throw error;
  }
}
