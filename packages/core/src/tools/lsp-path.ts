/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  pathHasRedirectorHop,
  tryRealpath,
  unescapePath,
} from '../utils/paths.js';

export function normalizeLspFilePath(filePath: string): string {
  return unescapePath(filePath.trim());
}

export function resolveLspDocumentUri(
  filePath: string,
  workspaceRoot: string,
): string | null {
  if (!filePath) return null;
  if (filePath.includes('://')) return filePath;

  const absolutePath = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(workspaceRoot, filePath);
  return pathToFileURL(absolutePath).toString();
}

export function lspUsesCallHierarchyItem(operation: unknown): boolean {
  return operation === 'incomingCalls' || operation === 'outgoingCalls';
}

function localPathForMatching(filePath: string): string | undefined {
  return pathHasRedirectorHop(filePath, true)
    ? undefined
    : tryRealpath(filePath);
}

/** Match the document URI and its backing file, or leave an unresolved file unknown. */
export function getLspDocumentPathsForMatching(
  input: Readonly<Record<string, unknown>>,
  workspaceRoot: string,
): readonly string[] | undefined {
  const usesItem = lspUsesCallHierarchyItem(input['operation']);
  const item = input['callHierarchyItem'];
  const itemUri =
    item && typeof item === 'object' && 'uri' in item ? item.uri : undefined;
  const inputPath = usesItem ? itemUri : input['filePath'];
  if (typeof inputPath !== 'string') return [];

  const normalizedPath = usesItem ? inputPath : normalizeLspFilePath(inputPath);
  const uri = usesItem
    ? normalizedPath
    : resolveLspDocumentUri(normalizedPath, workspaceRoot);
  if (uri === null) return [normalizedPath];
  if (!uri.toLowerCase().startsWith('file://')) return [uri];

  try {
    const absolutePath = fileURLToPath(uri);
    const backingPath = localPathForMatching(absolutePath);
    if (backingPath === undefined) return undefined;
    const backingRoot = localPathForMatching(workspaceRoot) ?? workspaceRoot;
    const localPaths = [
      absolutePath,
      backingPath,
      path.relative(workspaceRoot, absolutePath) || '.',
      path.relative(workspaceRoot, backingPath) || '.',
      path.relative(backingRoot, backingPath) || '.',
    ];
    return [
      ...new Set([
        uri,
        pathToFileURL(absolutePath).toString(),
        pathToFileURL(backingPath).toString(),
        ...localPaths,
        ...localPaths.map((localPath) => localPath.replaceAll(path.sep, '/')),
        normalizedPath,
      ]),
    ];
  } catch {
    return [uri];
  }
}
