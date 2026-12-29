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
  if (raw.startsWith('file://')) {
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
  if (raw.startsWith('file://') || raw.includes('://')) return raw;
  const resolved = resolveLspFilePath(raw, workspaceRoot);
  return resolved === undefined ? raw : pathToFileURL(resolved).toString();
}
