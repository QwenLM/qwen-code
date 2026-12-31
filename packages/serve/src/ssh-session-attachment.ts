/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUtf8 } from 'node:buffer';
import * as path from 'node:path';
import { readHistoryAttachment } from '@qwen-code/acp-bridge/sessionAttachments';
import type { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { sessionAttachmentsRoots } from './session-attachments-root.js';

export function resolveSshAttachmentRead(
  storage: Storage,
  sessionIds: readonly string[],
  filePath: string,
): (() => Promise<string>) | undefined {
  if (!path.isAbsolute(filePath)) return undefined;
  const base = storage.getRuntimeBaseDir();
  const { root, fallback } = sessionAttachmentsRoots(
    storage.getProjectRoot(),
    base,
  );
  const name = path.basename(filePath);
  // Match the advertised path exactly. Never open a tool-supplied path or
  // substitute a same-named file from another storage location.
  for (const location of [root, fallback]) {
    if (!location) continue;
    const id = sessionIds.find(
      (id) =>
        path.join(location, 'session-' + encodeURIComponent(id), name) ===
        filePath,
    );
    if (!id) continue;
    const anchor =
      location === root && fallback ? path.dirname(path.dirname(root)) : base;
    return async () => {
      const file = await readHistoryAttachment(
        { root: location, anchor },
        [id],
        name,
      );
      if (!file) throw new Error('Session attachment unavailable.');
      if (file.data.includes(0) || !isUtf8(file.data)) {
        throw new Error('SSH read_file supports UTF-8 text attachments only.');
      }
      return file.data.toString('utf8');
    };
  }
  return undefined;
}
