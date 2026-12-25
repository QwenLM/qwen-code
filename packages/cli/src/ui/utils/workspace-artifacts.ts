/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { hashFileSha256 } from '@qwen-code/qwen-code-core/omni/recognition.js';
import {
  WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY,
  type PersistedSessionArtifact,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { isLocalMediaOrDocument } from '@qwen-code/serve/local-path-open.js';

export type WorkspaceArtifact = PersistedSessionArtifact & {
  workspacePath: string;
  sessionId: string;
};

export async function* workspaceArtifacts(config: Config, signal: AbortSignal) {
  const service = config.getSessionService();
  const current = config.getSessionId();
  function check() {
    signal.throwIfAborted();
    if (!config.canUseLocalArtifacts() || config.getSessionId() !== current)
      throw new Error('Workspace unavailable');
  }
  check();
  async function read(id: string) {
    check();
    const snapshot = await service.readSessionArtifactSnapshot(id);
    return (snapshot?.artifacts ?? []).flatMap((a) =>
      a.storage === 'workspace' && a.workspacePath
        ? [{ ...a, sessionId: id, workspacePath: a.workspacePath }]
        : [],
    );
  }
  const recent = (a: WorkspaceArtifact, b: WorkspaceArtifact) =>
    b.updatedAt.localeCompare(a.updatedAt);
  let skipped = 0;
  let active: WorkspaceArtifact[] = [];
  try {
    await config.getChatRecordingService()?.flush();
    active = await read(current);
  } catch {
    skipped++;
  }
  check();
  yield { files: active.sort(recent), skipped };
  const ids = new Set(
    (
      await Promise.all([
        service.listAllProjectSessionIds('active'),
        service.listAllProjectSessionIds('archived'),
      ])
    ).flat(),
  );
  ids.delete(current);
  const history: WorkspaceArtifact[] = [];
  const pending = [...ids];
  for (let i = 0; i < pending.length; i += 4) {
    const batch = await Promise.allSettled(pending.slice(i, i + 4).map(read));
    check();
    for (const result of batch) {
      if (result.status === 'fulfilled') history.push(...result.value);
      else skipped++;
    }
  }
  yield { files: active.concat(history.sort(recent)), skipped };
}

export async function verifiedArtifactFile(
  config: Config,
  item: WorkspaceArtifact,
  signal: AbortSignal,
) {
  const relative = item.workspacePath;
  if (
    !config.canUseLocalArtifacts() ||
    item.status !== 'available' ||
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/).includes('..') ||
    !(
      isLocalMediaOrDocument(relative) ||
      /\.(md|txt|csv|tsv|json)$/i.test(relative)
    )
  )
    return;
  const root = await realpath(config.storage.getProjectRoot());
  const file = path.resolve(root, relative);
  const resolvedRelative = path.relative(root, file);
  if (
    resolvedRelative === '..' ||
    resolvedRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(resolvedRelative) ||
    (await realpath(file)) !== file
  )
    return;
  const stat = await lstat(file);
  const size =
    item.metadata?.[WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY] ??
    item.sizeBytes;
  const digest = item.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY];
  const modified = item.metadata?.[WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY];
  if (!stat.isFile() || (size !== undefined && size !== stat.size)) return;
  if (typeof digest === 'string') {
    if ((await hashFileSha256(file, signal)) !== digest) return;
  } else if (typeof modified === 'number' && modified !== stat.mtimeMs) return;
  if (
    signal.aborted ||
    !config.canUseLocalArtifacts() ||
    (await realpath(file)) !== file
  )
    return;
  return file;
}
