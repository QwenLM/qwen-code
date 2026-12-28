/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, readFile, realpath, rmdir, statfs } from 'node:fs/promises';
import path from 'node:path';
import {
  stableSessionArtifactId,
  WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY,
  WORKSPACE_CONTENT_SHA256_METADATA_KEY,
  WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY,
  type PersistedSessionArtifact,
} from '@qwen-code/qwen-code-core/services/session-artifact-persistence.js';
import type { preparePortableSession } from '@qwen-code/qwen-code-core/services/portable-session.js';
import {
  deleteArtifactSnapshot,
  readArtifactSnapshot,
  saveArtifactSnapshot,
} from '@qwen-code/qwen-code-core/tools/artifact/artifact-snapshots.js';
import {
  MAX_ARTIFACT_BYTES,
  sanitizeArtifactTitle,
  validateSelfContained,
  wrapArtifactHtml,
} from '@qwen-code/qwen-code-core/tools/artifact/html.js';
import type { ToolArtifact } from '@qwen-code/qwen-code-core/tools/tools.js';
import { isFsError, type WorkspaceFileSystem } from '../fs/index.js';
import { isPortableArtifactPath } from './artifact-path.js';
import { check, type PortableContext } from './bundle.js';
import { fileDigest, type readBundle } from './input.js';

type Bundle = Awaited<ReturnType<typeof readBundle>>;
type WorkspaceEntry = {
  relativePath: string;
  dev: string;
  ino: string;
  content?: { digest: string; ctime: string };
};
export type ImportEntry = WorkspaceEntry | { snapshot: ToolArtifact };

function workspaceFiles(ctx: PortableContext, sessionId: string) {
  return ctx.runtime.routeFileSystemFactory.forRequest({
    sessionId,
    route: 'POST /workspaces/:workspace/session-imports',
  });
}

async function destination(
  fs: WorkspaceFileSystem,
  root: string,
  relativePath: string,
) {
  const expected = path.join(root, relativePath);
  const resolved = await fs.resolve(expected, 'write');
  // An in-workspace symlink can redirect a harmless name into private state.
  check(
    resolved === expected,
    'invalid_artifact_path',
    'A file path contains a symlink.',
    409,
  );
  return resolved;
}

async function existing(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}

async function identity(file: string) {
  const { dev, ino, ctimeNs } = await lstat(file, { bigint: true });
  check(
    ino !== 0n,
    'target_changed',
    'Cannot verify imported file identity.',
    409,
  );
  return { dev: String(dev), ino: String(ino), ctime: String(ctimeNs) };
}

export async function restoreFiles(
  ctx: PortableContext,
  sessionId: string,
  bundle: Bundle,
  original: ReturnType<typeof preparePortableSession>,
  regenerate: boolean,
  created: ImportEntry[],
  checkpoint: () => Promise<void>,
) {
  const result = new Map<string, PersistedSessionArtifact>();
  if (!bundle.files.size || !bundle.manifest) return result;
  const { runtime } = ctx;
  ctx.assertCurrent();
  runtime.routeFileSystemFactory.assertCanWrite();
  const fs = workspaceFiles(ctx, sessionId);
  const root = await realpath(runtime.workspaceCwd);
  const prefix = regenerate ? 'imports/' + sessionId : '';
  const plans = [];
  const registrations = new Map(
    original.registeredArtifacts.map((a) => [a.id, a]),
  );
  let needed = 0;
  for (const item of bundle.manifest.artifacts) {
    if (!item.file) continue;
    const artifact = original.artifacts.find((a) => a.id === item.artifactId);
    check(
      artifact &&
        artifact.storage === item.storage &&
        artifact.kind === item.kind,
    );
    const staged = bundle.files.get(item.file.entry);
    check(staged);
    if (artifact.storage === 'workspace') {
      check(
        fs.deleteFileIfUnchanged,
        'unsupported_workspace',
        'This workspace does not support file restore.',
        403,
      );
      needed += item.file.sizeBytes;
      const relative = path.posix.join(prefix, item.file.relativePath);
      check(
        relative.length <= 500 && isPortableArtifactPath(relative),
        'invalid_artifact_path',
        'The destination file path is too long or too deeply nested.',
      );
      const target = await destination(fs, root, relative);
      check(
        !(await existing(target)),
        'file_already_exists',
        'A destination file already exists.',
        409,
      );
      plans.push({ artifact, staged, relative, file: item.file });
    } else {
      check(
        artifact.storage === 'published' &&
          artifact.kind === 'html' &&
          item.file.relativePath === 'index.html' &&
          item.file.sizeBytes <= MAX_ARTIFACT_BYTES,
      );
      plans.push({ artifact, staged, relative: undefined, file: item.file });
    }
  }
  const { bavail, bsize } = await statfs(root);
  check(
    bavail * bsize >= needed,
    'insufficient_space',
    'Not enough free space.',
    507,
  );
  const directories = new Set<string>();
  for (const { artifact, staged, relative, file } of plans) {
    const { source, createdAt, updatedAt } = registrations.get(artifact.id)!;
    const restored: PersistedSessionArtifact = {
      ...artifact,
      source,
      createdAt,
      updatedAt,
      sizeBytes: file.sizeBytes,
      status: 'available',
      retention: 'restorable',
      clientRetained: false,
    };
    ctx.assertCurrent();
    if (relative) {
      let parent = '';
      for (const part of relative.split('/').slice(0, -1)) {
        parent = path.posix.join(parent, part);
        if (directories.has(parent)) continue;
        const dir = await destination(fs, root, parent);
        const stat = await existing(dir);
        const priorIndex =
          parent === prefix
            ? created.findIndex(
                (entry) =>
                  'relativePath' in entry &&
                  !entry.content &&
                  entry.relativePath === parent,
              )
            : -1;
        const prior = created[priorIndex];
        if (stat) {
          check(
            stat.isDirectory() &&
              (parent !== prefix ||
                (prior &&
                  'relativePath' in prior &&
                  prior.dev === String(stat.dev) &&
                  prior.ino === String(stat.ino))),
            'file_already_exists',
            'A destination directory is in use.',
            409,
          );
        } else {
          ctx.assertCurrent();
          check(
            fs.createDirectory,
            'unsupported_workspace',
            'Local directories are required.',
            403,
          );
          try {
            await fs.createDirectory(dir);
          } catch (error) {
            // Only shared parents may have been created by a concurrent import.
            if (
              parent === prefix ||
              !isFsError(error) ||
              error.kind !== 'file_already_exists' ||
              !(
                await existing(await destination(fs, root, parent))
              )?.isDirectory()
            )
              throw error;
            directories.add(parent);
            continue;
          }
          const { dev, ino } = await identity(dir);
          if (priorIndex >= 0) created.splice(priorIndex, 1);
          created.push({ relativePath: parent, dev, ino });
          // A retry reuses the reserved ID and must recognize its own directory.
          await checkpoint();
        }
        directories.add(parent);
      }
      const data = await readFile(staged);
      const target = await destination(fs, root, relative);
      ctx.assertCurrent();
      await fs.writeBytesAtomic(target, data);
      const { dev, ino, ctime } = await identity(target);
      created.push({
        relativePath: relative,
        dev,
        ino,
        content: { digest: file.digest, ctime },
      });
      restored.workspacePath = relative;
      restored.id = stableSessionArtifactId(sessionId, 'workspace:' + relative);
      restored.metadata = {
        [WORKSPACE_CONTENT_SHA256_METADATA_KEY]: file.digest,
        [WORKSPACE_CONTENT_SIZE_BYTES_METADATA_KEY]: file.sizeBytes,
        [WORKSPACE_CONTENT_MTIME_MS_METADATA_KEY]: (await lstat(target))
          .mtimeMs,
      };
    } else {
      const fragment = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(await readFile(staged));
      check(validateSelfContained(fragment) === null);
      const title = sanitizeArtifactTitle(artifact.title);
      const html = wrapArtifactHtml(fragment, title);
      check(
        Buffer.byteLength(html) <= MAX_ARTIFACT_BYTES,
        'artifact_too_large',
        'The restored webpage exceeds the size limit.',
        413,
      );
      ctx.assertCurrent();
      const snapshot = await saveArtifactSnapshot(
        html,
        title,
        '',
        sessionId,
        runtime.sessionRuntimeBaseDir,
      );
      created.push({ snapshot });
      Object.assign(restored, snapshot, {
        id: stableSessionArtifactId(sessionId, 'managed:' + snapshot.managedId),
        source: 'tool',
        toolName: 'artifact',
      });
    }
    await checkpoint();
    result.set(artifact.id, restored);
  }
  return result;
}

export async function checkImportFiles(
  ctx: PortableContext,
  sessionId: string,
  created: ImportEntry[],
  mode: 'verify' | 'rollback',
) {
  if (!created.length) return;
  const rollback = mode === 'rollback';
  const { runtime } = ctx;
  const root = await realpath(runtime.workspaceCwd);
  const fs = workspaceFiles(ctx, sessionId);
  let changed = false;
  // On rollback process children first. Never recursively remove directories.
  for (const item of [...created].reverse()) {
    ctx.assertCurrent();
    try {
      if ('snapshot' in item) {
        await readArtifactSnapshot(
          item.snapshot,
          runtime.sessionRuntimeBaseDir,
        );
        if (rollback)
          await deleteArtifactSnapshot(
            item.snapshot,
            runtime.sessionRuntimeBaseDir,
            sessionId,
            undefined,
            ctx.assertCurrent,
          );
        continue;
      }
      const target = await destination(fs, root, item.relativePath);
      const { dev, ino, ctime } = await identity(target);
      check(dev === item.dev && ino === item.ino);
      if (item.content && rollback) {
        check(fs.deleteFileIfUnchanged);
        ctx.assertCurrent();
        await fs.deleteFileIfUnchanged(target, { dev, ino, ...item.content });
      } else if (item.content) {
        check(
          ctime === item.content.ctime &&
            (await fileDigest(target)) === item.content.digest,
        );
      } else if (rollback) {
        ctx.assertCurrent();
        await rmdir(target);
      }
    } catch (error) {
      // A directory this operation created can now hold unrelated files.
      const code = (error as NodeJS.ErrnoException).code;
      if (
        rollback &&
        (code === 'ENOENT' ||
          code === 'ENOTEMPTY' ||
          (isFsError(error) && error.kind === 'path_not_found'))
      )
        continue;
      changed = true;
    }
  }
  ctx.assertCurrent();
  check(!changed, 'target_changed', 'The destination files changed.', 409);
}
