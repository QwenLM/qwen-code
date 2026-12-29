/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function resolveLspFilePath(
  raw: string,
  workspaceRoot: string,
): string | undefined {
  if (raw.toLowerCase().startsWith('file://')) {
    try {
      return fileURLToPath(raw);
    } catch {
      return undefined;
    }
  }
  if (/^\\\\/.test(raw) || /^\\\?\?\\UNC\\/i.test(raw)) {
    return raw;
  }
  if (raw.includes('://')) return undefined;
  return path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw);
}

export function resolveLspUri(
  raw: string,
  workspaceRoot: string,
): string | null {
  if (!raw) return null;
  if (!raw.toLowerCase().startsWith('file://') && raw.includes('://')) {
    return raw;
  }
  const resolved = resolveLspFilePath(raw, workspaceRoot);
  if (resolved === undefined) return raw;
  return path.isAbsolute(resolved) ? pathToFileURL(resolved).toString() : raw;
}

export function resolveLspReadPaths(
  toolParams: Record<string, unknown>,
  targetDir: string,
): string[] {
  const callHierarchyItem = toolParams['callHierarchyItem'] as
    | { uri?: unknown }
    | undefined;
  const paths: string[] = [];
  for (const raw of [toolParams['filePath'], callHierarchyItem?.uri]) {
    if (typeof raw !== 'string' || !raw) continue;
    const resolved = resolveLspFilePath(raw, targetDir);
    if (resolved) paths.push(resolved);
  }
  return paths;
}
