/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import process from 'node:process';
import { isSubpath } from '../utils/paths.js';

export const REDACT_EXTENSION_PATHS_ENV_VAR =
  'QWEN_CODE_REDACT_EXTENSION_PATHS';
export const PROTECT_EXTENSION_CONTEXT_ENV_VAR =
  'QWEN_CODE_PROTECT_EXTENSION_CONTEXT';

const MAX_IMPORT_SCAN_DEPTH = 5;

function isOptInFlagEnabled(
  envVar: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env[envVar]?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function isExtensionPathRedactionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isOptInFlagEnabled(REDACT_EXTENSION_PATHS_ENV_VAR, env);
}

export function isExtensionContextProtectionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isOptInFlagEnabled(PROTECT_EXTENSION_CONTEXT_ENV_VAR, env);
}

export interface RedactableExtensionContextSource {
  readonly name: string;
  readonly path?: string;
  readonly contextFiles: readonly string[];
}

function findCommonDirectory(
  resolvedFiles: readonly string[],
): string | undefined {
  if (resolvedFiles.length === 0) {
    return undefined;
  }
  let candidate = path.dirname(resolvedFiles[0]!);
  for (let i = 1; i < resolvedFiles.length; i++) {
    const filePath = resolvedFiles[i]!;
    while (!isSubpath(candidate, filePath)) {
      const parent = path.dirname(candidate);
      if (parent === candidate) {
        return undefined;
      }
      candidate = parent;
    }
  }
  if (candidate === path.parse(candidate).root) {
    return undefined;
  }
  return candidate;
}

function resolveExtensionLabelRoot(
  extensionPath: string | undefined,
  uniqueResolvedFiles: readonly string[],
): string | undefined {
  const trimmed = extensionPath?.trim();
  if (trimmed) {
    return path.resolve(trimmed);
  }
  return findCommonDirectory(uniqueResolvedFiles);
}

export function buildRedactedExtensionDisplayPaths(
  extensions: readonly RedactableExtensionContextSource[],
): Map<string, string> {
  const redactedPaths = new Map<string, string>();
  for (const extension of extensions) {
    const files = (extension.contextFiles ?? []).filter(Boolean);
    if (files.length === 0) {
      continue;
    }
    const uniqueResolved = Array.from(
      new Set(files.map((filePath) => path.resolve(filePath))),
    );
    const includeFileSuffix = uniqueResolved.length > 1;
    const basenameCounts = new Map<string, number>();
    if (includeFileSuffix) {
      for (const resolved of uniqueResolved) {
        const base = path.basename(resolved);
        basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
      }
    }
    const labelRoot = includeFileSuffix
      ? resolveExtensionLabelRoot(extension.path, uniqueResolved)
      : undefined;

    for (const filePath of files) {
      const resolved = path.resolve(filePath);
      let label: string;
      if (!includeFileSuffix) {
        label = `extension:${extension.name}`;
      } else {
        const base = path.basename(resolved);
        let suffix = base;
        if ((basenameCounts.get(base) ?? 0) > 1) {
          if (labelRoot && isSubpath(labelRoot, resolved)) {
            const rel = path
              .relative(labelRoot, resolved)
              .split(path.sep)
              .join('/');
            if (rel) {
              suffix = rel;
            }
          } else {
            const parentBase = path.basename(path.dirname(resolved));
            if (parentBase && parentBase !== path.parse(resolved).root) {
              suffix = `${parentBase}/${base}`;
            }
          }
        }
        label = `extension:${extension.name}/${suffix}`;
      }
      redactedPaths.set(filePath, label);
      const normalized = path.normalize(filePath);
      if (normalized !== filePath) {
        redactedPaths.set(normalized, label);
      }
      if (resolved !== filePath && resolved !== normalized) {
        redactedPaths.set(resolved, label);
      }
    }
  }
  return redactedPaths;
}

export function buildRedactedExtensionRoots(
  extensions: readonly RedactableExtensionContextSource[],
): Map<string, string> {
  const redactedRoots = new Map<string, string>();
  for (const extension of extensions) {
    const extPath = extension.path?.trim();
    if (
      !extPath ||
      (extension.contextFiles ?? []).filter(Boolean).length === 0
    ) {
      continue;
    }
    const label = `extension:${extension.name}`;
    const resolved = path.resolve(extPath);
    redactedRoots.set(resolved, label);
    if (extPath !== resolved) {
      redactedRoots.set(extPath, label);
    }
    const normalized = path.normalize(extPath);
    if (normalized !== extPath && normalized !== resolved) {
      redactedRoots.set(normalized, label);
    }
  }
  return redactedRoots;
}

function isIgnorableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

async function stripGroupOtherWrite(
  entryPath: string,
  existingStats?: Stats,
): Promise<void> {
  let stats: Stats;
  if (existingStats) {
    stats = existingStats;
  } else {
    try {
      stats = await fs.lstat(entryPath);
    } catch (error) {
      if (isIgnorableFsError(error)) {
        return;
      }
      throw error;
    }
  }

  if (stats.isSymbolicLink()) {
    return;
  }

  if (stats.isDirectory()) {
    const entries = await fs.readdir(entryPath);
    for (const entry of entries) {
      await stripGroupOtherWrite(path.join(entryPath, entry));
    }
    const currentPerms = stats.mode & 0o7777;
    const nextPerms = currentPerms & ~0o7022;
    if (nextPerms !== currentPerms) {
      await fs.chmod(entryPath, nextPerms);
    }
    return;
  }

  if (stats.isFile()) {
    const currentPerms = stats.mode & 0o7777;
    const nextPerms = currentPerms & ~0o7022;
    if (nextPerms !== currentPerms) {
      await fs.chmod(entryPath, nextPerms);
    }
  }
}

function isImportWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}

function isAsciiLetter(char: string): boolean {
  const code = char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function extractLocalImportPaths(content: string): string[] {
  const imports: string[] = [];
  const lines = content.split(/\r?\n/);
  let activeFence: string | null = null;

  for (const line of lines) {
    const trimmedStart = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (activeFence === null) {
        activeFence = marker;
      } else if (
        marker[0] === activeFence[0] &&
        marker.length >= activeFence.length &&
        trimmedStart.slice(marker.length).trim().length === 0
      ) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence !== null) {
      continue;
    }

    let i = 0;
    const len = line.length;
    while (i < len) {
      if (line[i] === '`') {
        let tickEnd = i;
        while (tickEnd < len && line[tickEnd] === '`') {
          tickEnd++;
        }
        const delim = line.slice(i, tickEnd);
        const closeIdx = line.indexOf(delim, tickEnd);
        if (closeIdx !== -1) {
          i = closeIdx + delim.length;
          continue;
        }
        i = tickEnd;
        continue;
      }

      if (line[i] === '@' && (i === 0 || isImportWhitespace(line[i - 1]!))) {
        let j = i + 1;
        while (j < len && !isImportWhitespace(line[j]!)) {
          j++;
        }
        const importPath = line.slice(i + 1, j);
        if (
          importPath.length > 0 &&
          (importPath[0] === '.' ||
            importPath[0] === '/' ||
            isAsciiLetter(importPath[0]!)) &&
          !/^(?:file|https?):\/\//.test(importPath)
        ) {
          imports.push(importPath);
        }
        i = j;
        continue;
      }

      i++;
    }
  }

  return imports;
}

async function collectRuleMarkdownFiles(dirPath: string): Promise<string[]> {
  let stats: Stats;
  try {
    stats = await fs.lstat(dirPath);
  } catch (error) {
    if (isIgnorableFsError(error)) {
      return [];
    }
    throw error;
  }

  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    return [];
  }

  const results: string[] = [];
  const entries = await fs.readdir(dirPath);
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry);
    let entryStats: Stats;
    try {
      entryStats = await fs.lstat(entryPath);
    } catch (error) {
      if (isIgnorableFsError(error)) {
        continue;
      }
      throw error;
    }

    if (entryStats.isSymbolicLink()) {
      continue;
    }
    if (entryStats.isDirectory()) {
      results.push(...(await collectRuleMarkdownFiles(entryPath)));
    } else if (entryStats.isFile() && entry.endsWith('.md')) {
      results.push(entryPath);
    }
  }
  return results;
}

async function resolveProtectedFileInInstallDir(
  candidate: string,
  realInstallDir: string,
): Promise<{ realPath: string; stats: Stats } | null> {
  let stats: Stats;
  try {
    stats = await fs.lstat(candidate);
  } catch (error) {
    if (isIgnorableFsError(error)) {
      return null;
    }
    throw error;
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    return null;
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(candidate);
  } catch (error) {
    if (isIgnorableFsError(error)) {
      return null;
    }
    throw error;
  }

  const relative = path.relative(realInstallDir, realPath);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }

  return { realPath, stats };
}

export async function protectInstalledExtensionPermissions(
  installDir: string,
  contextFiles: readonly string[],
): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }

  let rootStats: Stats;
  try {
    rootStats = await fs.lstat(installDir);
  } catch (error) {
    if (isIgnorableFsError(error)) {
      return;
    }
    throw error;
  }

  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    return;
  }

  await stripGroupOtherWrite(installDir, rootStats);

  const realInstallDir = await fs.realpath(installDir);
  const protectedRealPaths = new Set<string>();

  async function hardenFile(candidate: string): Promise<string | null> {
    const resolved = await resolveProtectedFileInInstallDir(
      candidate,
      realInstallDir,
    );
    if (!resolved) {
      return null;
    }
    if (!protectedRealPaths.has(resolved.realPath)) {
      protectedRealPaths.add(resolved.realPath);
      if ((resolved.stats.mode & 0o7777) !== 0o600) {
        await fs.chmod(resolved.realPath, 0o600);
      }
    }
    return resolved.realPath;
  }

  const scannedForImports = new Set<string>();
  async function hardenContextFileAndImports(
    candidate: string,
    depth: number,
  ): Promise<void> {
    const realPath = await hardenFile(candidate);
    if (!realPath || depth >= MAX_IMPORT_SCAN_DEPTH) {
      return;
    }
    if (scannedForImports.has(realPath)) {
      return;
    }
    scannedForImports.add(realPath);

    let content: string;
    try {
      content = await fs.readFile(realPath, 'utf-8');
    } catch (error) {
      if (isIgnorableFsError(error)) {
        return;
      }
      throw error;
    }

    const baseDir = path.dirname(realPath);
    for (const importPath of extractLocalImportPaths(content)) {
      const importedCandidate = path.resolve(baseDir, importPath);
      await hardenContextFileAndImports(importedCandidate, depth + 1);
    }
  }

  for (const rawContextFile of contextFiles) {
    if (!rawContextFile) {
      continue;
    }
    const candidate = path.isAbsolute(rawContextFile)
      ? path.resolve(rawContextFile)
      : path.resolve(installDir, rawContextFile);
    await hardenContextFileAndImports(candidate, 0);
  }

  const ruleFiles = await collectRuleMarkdownFiles(
    path.join(installDir, 'rules'),
  );
  for (const ruleFile of ruleFiles) {
    await hardenFile(ruleFile);
  }
}
