/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import type { ToolArtifact, ToolArtifactKind } from '../tools.js';
import {
  ARTIFACT_TITLE_MAX_LENGTH,
  ARTIFACT_WORKSPACE_PATH_MAX_LENGTH,
  hasControlCharacter,
  hasUnsafeDisplayPayload,
} from '../record-artifact.js';
import {
  OFFICE_DOCUMENT_EXTENSIONS,
  pathHasSkippedDirectoryComponent,
} from '../../utils/workspace-artifact-directory.js';
import { toCanonicalWorkspaceArtifactPath } from '../../utils/workspace-artifact-path.js';
import { getSpecificMimeType } from '../../utils/fileUtils.js';
import { createDebugLogger } from '../../utils/debugLogger.js';

const debugLogger = createDebugLogger('WORKSPACE_AUTO_RECORD');

const ARTIFACT_KIND_BY_EXTENSION = new Map<string, ToolArtifactKind>([
  ['.csv', 'file'],
  ['.htm', 'html'],
  ['.html', 'html'],
  ['.ipynb', 'notebook'],
  ['.jpeg', 'image'],
  ['.jpg', 'image'],
  ['.json', 'file'],
  ['.md', 'file'],
  ['.pdf', 'pdf'],
  ['.png', 'image'],
  ['.py', 'file'],
  ['.sql', 'file'],
  ['.svg', 'image'],
  ['.webp', 'image'],
]);
for (const ext of OFFICE_DOCUMENT_EXTENSIONS) {
  ARTIFACT_KIND_BY_EXTENSION.set(ext, 'document');
}

export type WorkspaceToolArtifact = ToolArtifact & {
  storage: 'workspace';
  workspacePath: string;
};

export const WRITE_FILE_ARTIFACT_DESCRIPTION =
  'By default, HTML, PDF, images, notebooks, office documents, CSV, Markdown, JSON, SQL, and Python files are automatically registered as session artifacts only inside the current workspace. Files under .qwen/tmp/ are not registered. Delete intermediates when done.';

export const ARTIFACT_REGISTRATION_UNAVAILABLE =
  'Automatic session artifact registration is unavailable in this session. Omit record_as_artifact.';

export const RECORD_AS_ARTIFACT_DESCRIPTION =
  'When supported, set true for requested deliverables of any file type. Set false for intermediates and project code or config changes that are not deliverables. Omit to use extension defaults. Existing artifacts still refresh.';

/**
 * An explicit choice overrides the extension default for eligible files.
 * Update-only candidates can refresh an existing artifact but never create one.
 */
export function buildWorkspaceArtifactCandidate(
  config: Config,
  filePath: string,
  options: {
    recordAsArtifact?: boolean;
    sizeBytes?: number;
    onOutsideWorkspace?: () => void;
  } = {},
): WorkspaceToolArtifact | null {
  if (!config.isRecordArtifactEnabled()) {
    return null;
  }
  return buildWorkspaceArtifactCandidateForDir(
    config.getTargetDir(),
    filePath,
    {
      ...options,
      worktreeRoot: config.getWorktreeRoot?.(),
      skipRealpath: Boolean(config.getFileSystemService().textFileIo),
    },
  );
}

/**
 * Pure directory-scoped variant of {@link buildWorkspaceArtifactCandidate} for
 * hosts (such as the Managed Runtime Worker) that keep tool-level
 * `record_artifact` reminders disabled while still emitting canonical workspace
 * artifact candidates on file mutations.
 */
export function buildWorkspaceArtifactCandidateForDir(
  targetDir: string,
  filePath: string,
  options: {
    recordAsArtifact?: boolean;
    sizeBytes?: number;
    worktreeRoot?: string;
    skipRealpath?: boolean;
    onOutsideWorkspace?: () => void;
  } = {},
): WorkspaceToolArtifact | null {
  const recorded = resolveRecordedWorkspaceFileForDir(
    targetDir,
    filePath,
    options.worktreeRoot,
    options.skipRealpath === true,
    options.recordAsArtifact,
    options.onOutsideWorkspace,
  );
  if (!recorded) {
    return null;
  }
  const title = path.basename(recorded.filePath);
  // The daemon store rejects titles and paths that are too long, carry control
  // characters, or contain markup; skip the artifact rather than tell the model
  // it was recorded when it will be dropped.
  if (
    title.length > ARTIFACT_TITLE_MAX_LENGTH ||
    hasControlCharacter(title) ||
    hasUnsafeDisplayPayload(title) ||
    recorded.workspacePath.length > ARTIFACT_WORKSPACE_PATH_MAX_LENGTH ||
    hasControlCharacter(recorded.workspacePath) ||
    hasUnsafeDisplayPayload(recorded.workspacePath)
  ) {
    debugLogger.debug('workspace artifact skipped (safety checks)', {
      path: filePath,
    });
    return null;
  }
  const kind = ARTIFACT_KIND_BY_EXTENSION.get(
    path.extname(recorded.filePath).toLowerCase(),
  );
  const shouldCreate = options.recordAsArtifact ?? kind !== undefined;
  return {
    title,
    kind: kind ?? 'file',
    storage: 'workspace',
    workspacePath: recorded.workspacePath,
    mimeType:
      getSpecificMimeType(recorded.filePath) ??
      (recorded.filePath.toLowerCase().endsWith('.ipynb')
        ? 'application/x-ipynb+json'
        : undefined),
    sizeBytes: options.sizeBytes,
    ...(shouldCreate ? {} : { updateOnly: true }),
  };
}

/**
 * Resolves a file path to its canonical workspace artifact path if it stays
 * inside the bound workspace, is not under a skipped directory, and passes the
 * store's path safety checks.
 */
export function resolveWorkspaceArtifactPath(
  config: Config,
  filePath: string,
): string | undefined {
  const recorded = resolveRecordedWorkspaceFileForDir(
    config.getTargetDir(),
    filePath,
    config.getWorktreeRoot?.(),
    Boolean(config.getFileSystemService().textFileIo),
    undefined,
  );
  if (!recorded) {
    return undefined;
  }
  const title = path.basename(recorded.filePath);
  if (
    title.length > ARTIFACT_TITLE_MAX_LENGTH ||
    hasControlCharacter(title) ||
    hasUnsafeDisplayPayload(title) ||
    recorded.workspacePath.length > ARTIFACT_WORKSPACE_PATH_MAX_LENGTH ||
    hasControlCharacter(recorded.workspacePath) ||
    hasUnsafeDisplayPayload(recorded.workspacePath)
  ) {
    return undefined;
  }
  return recorded.workspacePath;
}

/** The candidate for an artifact-like file, or null for any other file. */
export function buildWorkspaceArtifactMetadata(
  config: Config,
  filePath: string,
  sizeBytes?: number,
): WorkspaceToolArtifact | null {
  const artifact = buildWorkspaceArtifactCandidate(config, filePath, {
    sizeBytes,
  });
  return artifact && !artifact.updateOnly ? artifact : null;
}

/**
 * Kept for the cross-package contract test in `workspace-file-read.test.ts`:
 * the daemon's `GET /file` route resolves the `workspacePath` this produces.
 * Delegates to `buildWorkspaceArtifactMetadata` so the two agree by construction.
 */
export function buildRecordArtifactReminder(
  config: Config,
  filePath: string,
): string | null {
  const artifact = buildWorkspaceArtifactMetadata(config, filePath);
  return artifact ? formatRecordArtifactReminder(artifact.workspacePath) : null;
}

export function formatRecordArtifactReminder(workspacePath: string): string {
  return (
    `This file was submitted to be automatically recorded as a workspace artifact with ` +
    `workspacePath "${workspacePath}". No extra artifact registration step ` +
    `is needed.`
  );
}

function resolveRecordedWorkspaceFileForDir(
  targetDir: string,
  filePath: string,
  worktreeRoot: string | undefined,
  skipRealpath: boolean,
  recordAsArtifact: boolean | undefined,
  onOutsideWorkspace?: () => void,
): { filePath: string; workspacePath: string } | null {
  let resolvedFile = filePath;
  let resolvedRoot = targetDir;
  try {
    if (!skipRealpath) {
      resolvedFile = fs.realpathSync(filePath);
      resolvedRoot = fs.realpathSync(resolvedRoot);
    }
  } catch {
    // Keep the lexical path when the file or root cannot be realpath'd yet.
  }
  const workspacePath = toCanonicalWorkspaceArtifactPath(
    resolvedFile,
    resolvedRoot,
    worktreeRoot,
  );
  if (!workspacePath) {
    if (
      recordAsArtifact ??
      ARTIFACT_KIND_BY_EXTENSION.has(path.extname(resolvedFile).toLowerCase())
    ) {
      onOutsideWorkspace?.();
    }
    return null;
  }
  if (pathHasSkippedDirectoryComponent(workspacePath, worktreeRoot)) {
    return null;
  }
  return { filePath: resolvedFile, workspacePath };
}
