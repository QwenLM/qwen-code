/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { preparePortableSession } from '@qwen-code/qwen-code-core/services/portable-session.js';
import {
  getWebPreviewSnapshotId,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY,
  type PersistedSessionArtifact,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import { readArtifactSnapshot } from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import { isFsError, MAX_UPLOAD_BYTES } from '../fs/index.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PortableContext } from './bundle.js';
import { isPortableArtifactPath } from './artifact-path.js';

type History = ReturnType<typeof preparePortableSession>;
export function fileVersion(file: string) {
  return fileVersionFromStat(
    lstatSync(file, { bigint: true, throwIfNoEntry: false }),
  );
}

export function fileVersionFromStat(stat?: BigIntStats) {
  if (!stat?.isFile() || !stat.ino || stat.birthtimeNs <= 0n) return undefined;
  return [
    stat.dev,
    stat.ino,
    stat.birthtimeNs,
    stat.ctimeNs,
    stat.mtimeNs,
    stat.size,
  ].join(':');
}

export interface TransferFile {
  artifactId: string;
  file: string;
  version?: string;
  digest: string;
  snapshot?: Pick<
    PersistedSessionArtifact,
    'kind' | 'storage' | 'title' | 'url' | 'managedId' | 'metadata'
  >;
  snapshotDirectoryVersion?: string;
  releaseStarted?: boolean;
  source: 'retained' | 'released' | 'pending';
  reason?: string;
}

function snapshotDirectoryVersion(stat?: BigIntStats) {
  if (!stat?.isDirectory() || !stat.ino || stat.birthtimeNs <= 0n)
    return undefined;
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export function matchesTransferFile(file: TransferFile): boolean {
  try {
    return (
      !!file.version &&
      fileVersion(file.file) === file.version &&
      realpathSync.native(
        file.snapshot?.url ? fileURLToPath(file.snapshot.url) : file.file,
      ) === file.file
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export function matchesSnapshotForRelease(file: TransferFile): boolean {
  if (!file.snapshot?.url || !file.snapshotDirectoryVersion) return false;
  const directory = path.dirname(file.file);
  const original = fileURLToPath(file.snapshot.url);
  try {
    if (
      realpathSync.native(path.dirname(path.dirname(original))) !==
      path.dirname(directory)
    )
      return false;
    const current = lstatSync(directory, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!current) return file.releaseStarted === true;
    if (snapshotDirectoryVersion(current) !== file.snapshotDirectoryVersion)
      return false;
    const content = lstatSync(file.file, {
      bigint: true,
      throwIfNoEntry: false,
    });
    return content
      ? content.nlink === 1n && matchesTransferFile(file)
      : file.releaseStarted === true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

type Staged = {
  path: string;
  entry: string;
  relativePath: string;
  sizeBytes: number;
  digest: string;
  origin: TransferFile;
};

async function stageWorkspaceFile(
  runtime: WorkspaceRuntime,
  artifact: PersistedSessionArtifact,
  relativePath: string,
  dest: string,
  remaining: number,
) {
  const fs = runtime.routeFileSystemFactory.forRequest({
    route: 'GET /workspaces/:workspace/session/:id/bundle',
  });
  const resolved = await fs.resolve(
    path.join(runtime.workspaceCwd, relativePath),
    'read',
  );
  const root = await realpath(runtime.workspaceCwd);
  if (resolved !== path.join(root, relativePath)) return 'denied';
  const before = await lstat(resolved, { bigint: true });
  if (!before.isFile()) return 'unsupported';
  if (before.size > Math.min(MAX_UPLOAD_BYTES, remaining)) return 'too_large';
  const recorded =
    artifact.metadata?.[WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY];
  const expectedSize =
    typeof recorded === 'number' ? recorded : artifact.sizeBytes;
  if (expectedSize !== undefined && expectedSize !== Number(before.size))
    return 'changed';
  const expected = artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY];
  if (typeof expected !== 'string') return 'unsupported';
  const hash = createHash('sha256');
  const output = await open(dest, 'wx', 0o600);
  try {
    let offset = 0;
    do {
      const part = await fs.readBytesWindow(resolved, { offset });
      if (
        part.sizeBytes !== Number(before.size) ||
        (!part.buffer.length && offset < before.size)
      )
        return 'changed';
      hash.update(part.buffer);
      await output.writeFile(part.buffer);
      offset += part.buffer.length;
    } while (offset < before.size);
    const after = await lstat(resolved, { bigint: true });
    const digest = hash.digest('hex');
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs ||
      after.size !== BigInt(offset) ||
      digest !== expected
    )
      return 'changed';
    return {
      // Content registration alone cannot establish exclusive ownership.
      origin: {
        artifactId: artifact.id,
        file: resolved,
        digest,
        version: fileVersionFromStat(before),
        source: 'retained' as const,
        reason: 'ownership_unverified',
      },
      path: dest,
      entry: 'artifacts/workspace/' + relativePath,
      relativePath,
      sizeBytes: offset,
      digest,
    };
  } finally {
    await output.close();
  }
}

async function stageFile(
  ctx: PortableContext,
  sessionId: string,
  artifact: PersistedSessionArtifact,
  dest: string,
  remaining: number,
) {
  const { runtime, policy } = ctx;
  const workspace = artifact.storage === 'workspace';
  if (artifact.storage === 'external_url') return 'reference';
  const snapshotId = getWebPreviewSnapshotId(artifact);
  if (!workspace && !snapshotId) return 'unsupported';
  if (!workspace && artifact.status !== 'available') return artifact.status;
  const relativePath = workspace ? artifact.workspacePath : 'index.html';
  if (
    !relativePath ||
    !isPortableArtifactPath(relativePath) ||
    (!workspace &&
      (!isPortableArtifactPath(artifact.id) || artifact.id.includes('/')))
  )
    return 'denied';
  if (policy) {
    try {
      if (
        !(await policy.canExportArtifact?.({
          workspaceId: runtime.workspaceId,
          sessionId,
          artifactId: artifact.id,
          relativePath,
        }))
      )
        return 'denied';
    } catch {
      return 'denied';
    }
  }
  ctx.assertCurrent();
  if (!workspace) {
    const original = path.join(
      runtime.sessionRuntimeBaseDir,
      'artifacts',
      'snapshots',
      snapshotId!,
      'index.html',
    );
    // The runtime base directory can be configured through an alias.
    const file = await realpath(original).catch(() => undefined);
    if (!file) return 'missing';
    const version = await lstat(file, { bigint: true })
      .then(fileVersionFromStat)
      .catch(() => undefined);
    const directoryVersion = await lstat(path.dirname(file), { bigint: true })
      .then(snapshotDirectoryVersion)
      .catch(() => undefined);
    const html = await readArtifactSnapshot(
      artifact,
      runtime.sessionRuntimeBaseDir,
    ).catch(() => undefined);
    if (html === undefined) return 'missing';
    const sizeBytes = Buffer.byteLength(html);
    if (sizeBytes > remaining) return 'too_large';
    await writeFile(dest, html, { flag: 'wx', mode: 0o600 });
    const {
      id: artifactId,
      kind,
      storage,
      title,
      url,
      managedId,
      metadata,
    } = artifact;
    const digest = createHash('sha256').update(html).digest('hex');
    const origin: TransferFile = {
      digest,
      artifactId,
      file,
      version,
      snapshotDirectoryVersion: directoryVersion,
      source: 'pending',
      snapshot: { kind, storage, title, url, managedId, metadata },
    };
    return {
      origin,
      path: dest,
      entry: 'artifacts/local/' + artifact.id + '/' + relativePath,
      relativePath,
      sizeBytes,
      digest,
    };
  }
  try {
    return await stageWorkspaceFile(
      runtime,
      artifact,
      relativePath,
      dest,
      remaining,
    );
  } catch (error) {
    if (isFsError(error)) {
      if (error.kind === 'path_not_found') return 'missing';
      if (error.kind === 'hash_mismatch') return 'changed';
      if (error.kind !== 'io_error') return 'denied';
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'EACCES' || code === 'EPERM') return 'denied';
    throw error;
  }
}

export async function stageArtifacts(
  ctx: PortableContext,
  sessionId: string,
  registrations: PersistedSessionArtifact[],
  history: History,
  live: boolean,
  stage: string | undefined,
  remaining: number,
) {
  const artifacts = [];
  const files: Staged[] = [];
  const source = new Map(registrations.map((a) => [a.id, a]));
  const current =
    stage && live
      ? ((await ctx.runtime.bridge.getCommittedSessionArtifacts?.(sessionId)) ??
        [])
      : undefined;
  let partial = history.artifactsIncomplete;
  const destinations = new Set<string>();
  for (const { id: artifactId, ...data } of history.artifacts) {
    const item = { artifactId, ...data };
    if (!stage) {
      artifacts.push({ ...item, status: 'excluded' });
      continue;
    }
    const original = source.get(artifactId);
    const active = current?.find((a) => a.id === artifactId);
    if (
      !original ||
      original.storage !== data.storage ||
      original.kind !== data.kind ||
      (current &&
        (!active ||
          active.workspacePath !== original.workspacePath ||
          active.managedId !== original.managedId ||
          active.revision !== original.revision ||
          // Refreshing workspace status can update updatedAt without a new registration.
          (original.storage === 'workspace'
            ? active.createdAt !== original.createdAt
            : active.updatedAt !== original.updatedAt)))
    ) {
      artifacts.push({ ...item, status: 'changed' });
      partial = true;
      continue;
    }
    if (
      original.storage !== 'workspace' &&
      active &&
      active.status !== 'available'
    ) {
      artifacts.push({ ...item, status: active.status });
      partial = true;
      continue;
    }
    const dest = path.join(stage, String(artifacts.length));
    const result = await stageFile(ctx, sessionId, original, dest, remaining);
    if (typeof result === 'string') {
      // Discard even partially staged bytes before trying the next file.
      await rm(dest, { force: true });
      artifacts.push({ ...item, status: result });
      if (result !== 'reference') partial = true;
      continue;
    }
    const { entry, relativePath, sizeBytes, digest } = result;
    if (destinations.has(entry)) {
      await rm(dest);
      artifacts.push({ ...item, status: 'unsupported' });
      partial = true;
      continue;
    }
    destinations.add(entry);
    files.push(result);
    remaining -= sizeBytes;
    artifacts.push({
      ...item,
      status: 'included',
      file: { entry, relativePath, sizeBytes, digest },
    });
  }
  return {
    artifacts,
    files,
    artifactMode: !stage ? 'excluded' : partial ? 'partial' : 'complete',
  };
}
