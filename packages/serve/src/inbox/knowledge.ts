/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readFileHandleBytes } from '@qwen-code/qwen-code-core/utils/file-read-source.js';
import { openNoFollowWithParentIdentity } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';

export type InboxKnowledge = { workspaceId: string } & (
  | { text: string }
  | { path: string }
);
export interface TrustedInboxProject {
  workspaceId: string;
  root: string;
}

const excerptBytes = 4096;

function decodeExcerpt(bytes: Buffer) {
  return new TextDecoder('utf-8', { fatal: true }).decode(
    bytes.subarray(0, excerptBytes),
    { stream: bytes.length >= excerptBytes },
  );
}

async function readExcerpt(
  root: string,
  relative: string,
  signal: AbortSignal,
) {
  if (
    !path.isAbsolute(root) ||
    !relative ||
    path.win32.isAbsolute(relative) ||
    relative.includes(':') ||
    relative.split(/[\\/]/).includes('..')
  )
    throw new Error('Invalid knowledge path');
  const file = path.resolve(root, relative);
  if ((await realpath(file)) !== file)
    throw new Error('Non-canonical knowledge path');
  const handle = await openNoFollowWithParentIdentity(file, {
    nonBlocking: true,
  });
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !opened.ino)
      throw new Error('Invalid knowledge file');
    const current = await stat(file, { bigint: true });
    if (
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      (await realpath(file)) !== file ||
      (process.platform === 'linux' &&
        (await realpath(`/proc/self/fd/${handle.fd}`)) !== file)
    )
      throw new Error('Knowledge path changed');
    return decodeExcerpt(
      await readFileHandleBytes(handle, excerptBytes, signal),
    );
  } finally {
    await handle.close();
  }
}

export async function loadInboxKnowledge(
  entries: readonly InboxKnowledge[],
  project: TrustedInboxProject,
  signal: AbortSignal,
): Promise<string[]> {
  const excerpts: string[] = [];
  for (const entry of entries) {
    if (entry.workspaceId !== project.workspaceId) continue;
    signal.throwIfAborted();
    if (excerpts.length === 8) throw new Error('Too many knowledge sources');
    excerpts.push(
      'text' in entry
        ? decodeExcerpt(Buffer.from(entry.text.slice(0, excerptBytes)))
        : await readExcerpt(project.root, entry.path, signal),
    );
  }
  return excerpts;
}
