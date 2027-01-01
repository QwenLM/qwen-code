/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat } from 'node:fs/promises';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { sessionAttachmentsRoots } from '@qwen-code/serve/session-attachments-root.js';

export function historyAttachmentRoots(config: Config) {
  const base = config.storage.getRuntimeBaseDir();
  const { root, fallback } = sessionAttachmentsRoots(
    config.storage.getProjectRoot(),
    base,
  );
  return {
    primary: {
      root,
      anchor: fallback ? path.dirname(path.dirname(root)) : base,
    },
    legacy: fallback ? { root: fallback, anchor: base } : undefined,
  };
}

export async function resolveVideoAttachment(
  config: Config,
  sessionId: string,
  ref: string,
): Promise<string | undefined> {
  if (sessionId !== config.getSessionId()) return undefined;
  const roots = sessionAttachmentsRoots(
    config.getTargetDir(),
    config.storage.getRuntimeBaseDir(),
  );
  const name = ref.startsWith('attachment:')
    ? ref.slice('attachment:'.length)
    : path.basename(ref);
  if (
    !name ||
    name !== path.basename(name) ||
    name === '.' ||
    name === '..' ||
    name.includes('\\')
  )
    return undefined;
  for (const root of [roots.root, roots.fallback]) {
    if (!root) continue;
    const directory = path.join(
      root,
      'session-' + encodeURIComponent(sessionId),
    );
    const file = path.join(directory, name);
    if (!ref.startsWith('attachment:') && path.resolve(ref) !== file) continue;
    Storage.assertPathWithinDirectory(file, root, 'Invalid attachment path.');
    if (
      (await lstat(directory).catch(() => undefined))?.isDirectory() &&
      (await lstat(file).catch(() => undefined))?.isFile()
    )
      return file;
  }
  return undefined;
}
