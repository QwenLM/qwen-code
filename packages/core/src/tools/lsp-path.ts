/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { unescapePath } from '../utils/paths.js';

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

/** Match local documents by URI or by absolute and workspace-relative paths. */
export function getLspDocumentPathsForMatching(
  filePath: string,
  workspaceRoot: string,
): readonly string[] {
  const normalizedPath = normalizeLspFilePath(filePath);
  const uri = resolveLspDocumentUri(normalizedPath, workspaceRoot);
  if (uri === null) return [normalizedPath];
  if (!uri.toLowerCase().startsWith('file://')) return [uri];

  try {
    const absolutePath = fileURLToPath(uri);
    const relativePath = path.relative(workspaceRoot, absolutePath) || '.';
    return [
      ...new Set([
        uri,
        pathToFileURL(absolutePath).toString(),
        absolutePath,
        relativePath,
        absolutePath.replaceAll(path.sep, '/'),
        relativePath.replaceAll(path.sep, '/'),
        normalizedPath,
      ]),
    ];
  } catch {
    return [uri];
  }
}
