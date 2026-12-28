/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  HookEventName,
  HookType,
  isNonBlankHookCommand,
  type CommandHookConfig,
  type HookOnFailure,
  type HttpHookConfig,
} from '../hooks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { normalizeContent } from '../utils/textUtils.js';
import {
  SkillError,
  SkillErrorCode,
  parseModelField,
  parsePathsField,
  validateSkillName,
  type SkillConfig,
  type SkillHooksSettings,
} from './types.js';

const debugLogger = createDebugLogger('BUNDLED_SKILLS_MANIFEST');

export const BUNDLED_SKILLS_MANIFEST_VERSION = 1 as const;
export const BUNDLED_SKILLS_MANIFEST_FILENAME = 'bundled-skills-manifest.json';

const FRONTMATTER_HEADER_RE = /^---\n[\s\S]*?\n---(?:\n|$)/;
const VALID_HOOK_EVENTS = new Set<string>(Object.values(HookEventName));
const VALID_ERROR_CODES = new Set<string>(Object.values(SkillErrorCode));
const VALID_ON_FAILURE = new Set<HookOnFailure>(['continue', 'block']);

export interface BundledSkillManifestEntry {
  dirName: string;
  relativeFilePath: string;
  name: string;
  description: string;
  allowedTools?: string[];
  mcpServers?: string[];
  model?: string;
  hooks?: SkillHooksSettings;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  argumentHint?: string;
  whenToUse?: string;
  paths?: string[];
  priority?: number;
  warnings?: string[];
}

export interface BundledSkillManifestParseError {
  relativeFilePath: string;
  message: string;
  code: SkillErrorCode;
}

export interface BundledSkillsManifest {
  version: typeof BUNDLED_SKILLS_MANIFEST_VERSION;
  skills: BundledSkillManifestEntry[];
  parseErrors: BundledSkillManifestParseError[];
}

type SkillBodyLoadErrorHandler = (filePath: string, error: SkillError) => void;
type SkillBodyLoadSuccessHandler = (filePath: string) => void;

interface LazyBodyState {
  filePath: string;
  inFlight?: Promise<string>;
  onLoadError?: SkillBodyLoadErrorHandler;
  onLoadSuccess?: SkillBodyLoadSuccessHandler;
}

const LAZY_BODY_STATE = new WeakMap<SkillConfig, LazyBodyState>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeDirName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === 'number' && Number.isFinite(value))
  );
}

function isOptionalOnFailure(
  value: unknown,
): value is HookOnFailure | undefined {
  return (
    value === undefined ||
    (typeof value === 'string' && VALID_ON_FAILURE.has(value as HookOnFailure))
  );
}

function isValidHookConfig(
  value: unknown,
): value is CommandHookConfig | HttpHookConfig {
  if (!isPlainObject(value)) return false;
  if (
    !isOptionalFiniteNumber(value['timeout']) ||
    !isOptionalString(value['statusMessage']) ||
    (value['enabled'] !== undefined && typeof value['enabled'] !== 'boolean') ||
    !isOptionalOnFailure(value['onFailure']) ||
    !isOptionalString(value['if']) ||
    (value['once'] !== undefined && value['once'] !== true)
  ) {
    return false;
  }

  if (value['type'] === HookType.Command) {
    if (typeof value['command'] !== 'string') return false;
    if (value['args'] !== undefined) {
      if (
        !isStringArray(value['args']) ||
        !isNonBlankHookCommand(value['command'])
      ) {
        return false;
      }
    }
    if (
      value['shell'] !== undefined &&
      value['shell'] !== 'bash' &&
      value['shell'] !== 'powershell'
    ) {
      return false;
    }
    return true;
  }

  if (value['type'] === HookType.Http) {
    if (typeof value['url'] !== 'string') return false;
    if (value['headers'] !== undefined) {
      if (
        !isPlainObject(value['headers']) ||
        !Object.values(value['headers']).every((v) => typeof v === 'string')
      ) {
        return false;
      }
    }
    if (
      value['allowedEnvVars'] !== undefined &&
      !isStringArray(value['allowedEnvVars'])
    ) {
      return false;
    }
    return true;
  }

  return false;
}

function isValidHooksSettings(value: unknown): value is SkillHooksSettings {
  if (!isPlainObject(value)) return false;
  for (const [eventName, matchers] of Object.entries(value)) {
    if (
      !VALID_HOOK_EVENTS.has(eventName) ||
      !Array.isArray(matchers) ||
      matchers.length === 0
    ) {
      return false;
    }
    for (const matcher of matchers) {
      if (!isPlainObject(matcher)) return false;
      if (!isOptionalString(matcher['matcher'])) return false;
      if (!Array.isArray(matcher['hooks']) || matcher['hooks'].length === 0) {
        return false;
      }
      if (!matcher['hooks'].every(isValidHookConfig)) return false;
    }
  }
  return true;
}

function parseManifestEntry(raw: unknown): BundledSkillManifestEntry | null {
  if (!isPlainObject(raw)) return null;

  const { dirName, relativeFilePath, name, description } = raw;
  if (!isSafeDirName(dirName)) return null;
  if (relativeFilePath !== `${dirName}/SKILL.md`) return null;
  if (typeof name !== 'string' || name.trim() === '') return null;
  if (typeof description !== 'string' || description.trim() === '') return null;

  try {
    validateSkillName(name);
  } catch {
    return null;
  }

  if (
    raw['allowedTools'] !== undefined &&
    !isStringArray(raw['allowedTools'])
  ) {
    return null;
  }

  if (raw['mcpServers'] !== undefined && !isStringArray(raw['mcpServers'])) {
    return null;
  }

  let model: string | undefined;
  if (raw['model'] !== undefined) {
    try {
      const parsedModel = parseModelField({ model: raw['model'] });
      if (parsedModel === undefined || parsedModel !== raw['model']) {
        return null;
      }
      model = parsedModel;
    } catch {
      return null;
    }
  }

  if (raw['hooks'] !== undefined && !isValidHooksSettings(raw['hooks'])) {
    return null;
  }

  if (
    raw['userInvocable'] !== undefined &&
    typeof raw['userInvocable'] !== 'boolean'
  ) {
    return null;
  }

  if (
    raw['disableModelInvocation'] !== undefined &&
    raw['disableModelInvocation'] !== true
  ) {
    return null;
  }

  if (!isOptionalString(raw['argumentHint'])) return null;
  if (!isOptionalString(raw['whenToUse'])) return null;

  let paths: string[] | undefined;
  if (raw['paths'] !== undefined) {
    if (!isStringArray(raw['paths']) || raw['paths'].length === 0) return null;
    try {
      const parsedPaths = parsePathsField({ paths: raw['paths'] });
      if (!parsedPaths || parsedPaths.length !== raw['paths'].length) {
        return null;
      }
      paths = parsedPaths;
    } catch {
      return null;
    }
  }

  if (!isOptionalFiniteNumber(raw['priority'])) return null;
  if (raw['warnings'] !== undefined && !isStringArray(raw['warnings'])) {
    return null;
  }

  return {
    dirName,
    relativeFilePath,
    name,
    description,
    ...(raw['allowedTools'] !== undefined
      ? { allowedTools: raw['allowedTools'] }
      : {}),
    ...(raw['mcpServers'] !== undefined
      ? { mcpServers: raw['mcpServers'] }
      : {}),
    ...(model !== undefined ? { model } : {}),
    ...(raw['hooks'] !== undefined ? { hooks: raw['hooks'] } : {}),
    ...(raw['userInvocable'] !== undefined
      ? { userInvocable: raw['userInvocable'] }
      : {}),
    ...(raw['disableModelInvocation'] !== undefined
      ? { disableModelInvocation: raw['disableModelInvocation'] }
      : {}),
    ...(raw['argumentHint'] !== undefined
      ? { argumentHint: raw['argumentHint'] }
      : {}),
    ...(raw['whenToUse'] !== undefined ? { whenToUse: raw['whenToUse'] } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(raw['priority'] !== undefined ? { priority: raw['priority'] } : {}),
    ...(raw['warnings'] !== undefined ? { warnings: raw['warnings'] } : {}),
  };
}

function parseManifestError(
  raw: unknown,
): BundledSkillManifestParseError | null {
  if (!isPlainObject(raw)) return null;
  const { relativeFilePath, message, code } = raw;
  if (typeof relativeFilePath !== 'string') return null;
  const parts = relativeFilePath.split('/');
  if (
    parts.length !== 2 ||
    !isSafeDirName(parts[0]) ||
    parts[1] !== 'SKILL.md'
  ) {
    return null;
  }
  if (typeof message !== 'string') return null;
  if (typeof code !== 'string' || !VALID_ERROR_CODES.has(code)) return null;
  return {
    relativeFilePath,
    message,
    code: code as SkillErrorCode,
  };
}

/**
 * Parses and validates a pre-parsed bundled skills manifest JSON string.
 * Returns `null` when the payload is corrupt, incompatible, or fails any
 * structural check so callers can fall back cleanly to directory scanning.
 */
export function parseBundledSkillsManifest(
  raw: string,
): BundledSkillsManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;
  if (parsed['version'] !== BUNDLED_SKILLS_MANIFEST_VERSION) return null;
  if (
    !Array.isArray(parsed['skills']) ||
    !Array.isArray(parsed['parseErrors'])
  ) {
    return null;
  }

  const skills: BundledSkillManifestEntry[] = [];
  const seenDirs = new Set<string>();
  for (const item of parsed['skills']) {
    const entry = parseManifestEntry(item);
    if (!entry || seenDirs.has(entry.dirName)) return null;
    seenDirs.add(entry.dirName);
    skills.push(entry);
  }

  const parseErrors: BundledSkillManifestParseError[] = [];
  for (const item of parsed['parseErrors']) {
    const entry = parseManifestError(item);
    if (!entry) return null;
    parseErrors.push(entry);
  }

  return {
    version: BUNDLED_SKILLS_MANIFEST_VERSION,
    skills,
    parseErrors,
  };
}

/**
 * Extracts only the trimmed markdown body from a SKILL.md string without
 * parsing YAML frontmatter. Mirrors the frontmatter fence matching used by
 * `SkillManager.parseSkillContent` and `parseSkillContent`.
 */
export function extractSkillBody(content: string): string {
  const normalizedContent = normalizeContent(content);
  const match = FRONTMATTER_HEADER_RE.exec(normalizedContent);
  if (!match) {
    throw new Error('Invalid format: missing YAML frontmatter');
  }
  return normalizedContent.slice(match[0].length).trim();
}

function defineConcreteBody(skill: SkillConfig, body: string): void {
  LAZY_BODY_STATE.delete(skill);
  Object.defineProperty(skill, 'body', {
    value: body,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function readSkillBodySync(filePath: string): string {
  let raw: string;
  try {
    raw = fsSync.readFileSync(filePath, 'utf8');
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    throw new SkillError(
      `Failed to read skill file: ${errorMessage}`,
      SkillErrorCode.FILE_ERROR,
    );
  }

  try {
    return extractSkillBody(raw);
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    throw new SkillError(
      `Failed to parse skill file: ${errorMessage}`,
      SkillErrorCode.PARSE_ERROR,
    );
  }
}

export function attachLazySkillBody(
  skill: SkillConfig,
  filePath: string,
  onLoadError?: SkillBodyLoadErrorHandler,
  onLoadSuccess?: SkillBodyLoadSuccessHandler,
): void {
  const state: LazyBodyState = { filePath, onLoadError, onLoadSuccess };
  LAZY_BODY_STATE.set(skill, state);
  Object.defineProperty(skill, 'body', {
    enumerable: true,
    configurable: true,
    get(): string {
      try {
        const body = readSkillBodySync(filePath);
        defineConcreteBody(skill, body);
        state.onLoadSuccess?.(filePath);
        return body;
      } catch (error) {
        const skillError =
          error instanceof SkillError
            ? error
            : new SkillError(
                `Failed to load skill file: ${error instanceof Error ? error.message : 'Unknown error'}`,
                SkillErrorCode.FILE_ERROR,
              );
        debugLogger.error(
          `Failed to load bundled skill body from ${filePath}: ${skillError.message}`,
        );
        state.onLoadError?.(filePath, skillError);
        throw skillError;
      }
    },
    set(value: string): void {
      defineConcreteBody(skill, value);
    },
  });
}

/**
 * Materializes a `SkillConfig` from a validated manifest entry, binding
 * `filePath` and `skillRoot` to the runtime installation directory and
 * deferring `SKILL.md` body reads until the skill is actually loaded or read.
 */
export function materializeBundledSkillFromManifest(
  entry: BundledSkillManifestEntry,
  baseDir: string,
  onLoadError?: SkillBodyLoadErrorHandler,
  onLoadSuccess?: SkillBodyLoadSuccessHandler,
): SkillConfig {
  const filePath = path.join(baseDir, entry.dirName, 'SKILL.md');
  const skillRoot = path.dirname(filePath);
  const config: SkillConfig = {
    name: entry.name,
    description: entry.description,
    allowedTools: entry.allowedTools ? [...entry.allowedTools] : undefined,
    mcpServers: entry.mcpServers ? [...entry.mcpServers] : undefined,
    hooks: entry.hooks ? structuredClone(entry.hooks) : undefined,
    skillRoot,
    argumentHint: entry.argumentHint,
    model: entry.model,
    level: 'bundled',
    filePath,
    body: '',
    whenToUse: entry.whenToUse,
    disableModelInvocation: entry.disableModelInvocation,
    userInvocable: entry.userInvocable,
    paths: entry.paths ? [...entry.paths] : undefined,
    priority: entry.priority,
  };
  attachLazySkillBody(config, filePath, onLoadError, onLoadSuccess);
  return config;
}

export function bindSkillBodyErrorHandler(
  skill: SkillConfig,
  onLoadError?: SkillBodyLoadErrorHandler,
  onLoadSuccess?: SkillBodyLoadSuccessHandler,
): void {
  const state = LAZY_BODY_STATE.get(skill);
  if (state) {
    state.onLoadError = onLoadError;
    state.onLoadSuccess = onLoadSuccess;
  }
}

/**
 * Asynchronously loads and caches the body for a manifest-backed bundled
 * skill. No-op for skills whose body is already resident in memory.
 */
export async function ensureSkillBodyLoaded(
  skill: SkillConfig,
): Promise<SkillConfig> {
  const state = LAZY_BODY_STATE.get(skill);
  if (!state) {
    return skill;
  }

  let bodyPromise = state.inFlight;
  if (!bodyPromise) {
    bodyPromise = (async () => {
      let raw: string;
      try {
        raw = await fs.readFile(state.filePath, 'utf8');
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        throw new SkillError(
          `Failed to read skill file: ${errorMessage}`,
          SkillErrorCode.FILE_ERROR,
        );
      }

      try {
        return extractSkillBody(raw);
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        throw new SkillError(
          `Failed to parse skill file: ${errorMessage}`,
          SkillErrorCode.PARSE_ERROR,
        );
      }
    })().catch((error: unknown) => {
      const skillError =
        error instanceof SkillError
          ? error
          : new SkillError(
              `Failed to load skill file: ${error instanceof Error ? error.message : 'Unknown error'}`,
              SkillErrorCode.FILE_ERROR,
            );
      state.onLoadError?.(state.filePath, skillError);
      throw skillError;
    });
    state.inFlight = bodyPromise;
  }

  try {
    const body = await bodyPromise;
    // Another caller or explicit assignment may have replaced `body` while
    // this read was in flight; only finalize if still lazy.
    if (LAZY_BODY_STATE.has(skill)) {
      defineConcreteBody(skill, body);
      state.onLoadSuccess?.(state.filePath);
    }
    return skill;
  } finally {
    if (state.inFlight === bodyPromise) {
      state.inFlight = undefined;
    }
  }
}

/**
 * Clones a `SkillConfig` for cache isolation without forcing a lazy bundled
 * skill to read its `SKILL.md` body from disk.
 */
export function cloneSkillConfig(skill: SkillConfig): SkillConfig {
  const state = LAZY_BODY_STATE.get(skill);
  if (!state) {
    const { body, ...metadata } = skill;
    return {
      ...structuredClone(metadata),
      body,
    };
  }

  const metadata: Record<string, unknown> = {};
  for (const key of Object.keys(skill)) {
    if (key === 'body') continue;
    metadata[key] = (skill as unknown as Record<string, unknown>)[key];
  }
  const cloned = structuredClone(metadata) as unknown as SkillConfig;
  attachLazySkillBody(cloned, state.filePath);
  return cloned;
}
