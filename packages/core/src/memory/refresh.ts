/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { ToolNames, canonicalToolName } from '../tools/tool-names.js';
import { extractShellOperationsAcrossCommand } from '../permissions/shell-semantics.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getAllMemoryFilenames } from '../utils/memory-constants.js';
import { isAllowedMemoryPath } from './memory-scoped-agent-config.js';
import type { ProjectMemoryOwner } from './paths.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_REFRESH');

export interface MemoryWriteCandidate {
  toolName: string;
  args?: Record<string, unknown>;
  status?: string;
}

export interface RefreshMemoryAfterWriteOptions {
  logContext?: string;
}

const WRITE_TOOL_NAMES = new Set<string>([
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
]);

function candidateFilePath(
  args: Record<string, unknown> | undefined,
): string | undefined {
  const value = args?.['file_path'] ?? args?.['path'] ?? args?.['target_file'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function resolveCandidatePath(filePath: string, projectRoot: string): string {
  return path.resolve(projectRoot, filePath);
}

function isSuccessfulWrite(candidate: MemoryWriteCandidate): boolean {
  if (candidate.status !== undefined && candidate.status !== 'success') {
    return false;
  }
  return WRITE_TOOL_NAMES.has(canonicalToolName(candidate.toolName));
}

function logPrefix(
  options?: Pick<RefreshMemoryAfterWriteOptions, 'logContext'>,
) {
  return options?.logContext ? `${options.logContext}: ` : '';
}

function resolveMemoryScope(
  filePath: string,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): 'project' | 'user' | undefined {
  const resolved = resolveCandidatePath(filePath, projectRoot);
  if (!isAllowedMemoryPath(resolved, projectRoot, {}, owner)) {
    return undefined;
  }
  return isAllowedMemoryPath(
    resolved,
    projectRoot,
    { includeUserMemory: false },
    owner,
  )
    ? 'project'
    : 'user';
}

function classifyWrittenMemoryScope(
  candidate: MemoryWriteCandidate,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): 'project' | 'user' | undefined {
  if (!isSuccessfulWrite(candidate)) {
    return undefined;
  }
  const filePath = candidateFilePath(candidate.args);
  if (!filePath) {
    return undefined;
  }
  return resolveMemoryScope(filePath, projectRoot, owner);
}

function classifyRemovedMemoryScopes(
  candidate: MemoryWriteCandidate,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Array<'project' | 'user'> {
  if (candidate.status !== undefined && candidate.status !== 'success') {
    return [];
  }
  if (canonicalToolName(candidate.toolName) !== ToolNames.SHELL) {
    return [];
  }
  const command = candidate.args?.['command'];
  if (typeof command !== 'string' || command.length === 0) {
    return [];
  }
  let operations;
  try {
    operations = extractShellOperationsAcrossCommand(command, projectRoot);
  } catch {
    return [];
  }
  const scopes = new Set<'project' | 'user'>();
  for (const operation of operations) {
    // `edit` is how the shell-semantics extractor classifies removal commands
    // (rm, rmdir, unlink, shred) and in-place edits.
    if (operation.virtualTool !== 'edit' || !operation.filePath) {
      continue;
    }
    const scope = resolveMemoryScope(operation.filePath, projectRoot, owner);
    if (scope) scopes.add(scope);
  }
  return [...scopes];
}

function classifySuccessfulCallMemoryScopes(
  candidate: MemoryWriteCandidate,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Array<'project' | 'user'> {
  const written = classifyWrittenMemoryScope(candidate, projectRoot, owner);
  if (written) {
    return [written];
  }
  return classifyRemovedMemoryScopes(candidate, projectRoot, owner);
}

export function didWriteManagedMemory(
  candidates: readonly MemoryWriteCandidate[],
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): boolean {
  return candidates.some(
    (candidate) =>
      classifySuccessfulCallMemoryScopes(candidate, projectRoot, owner).length >
      0,
  );
}

export function didWriteProjectContextFile(
  candidates: readonly MemoryWriteCandidate[],
  projectRoot: string,
): boolean {
  const contextFilePaths = new Set(
    getAllMemoryFilenames()
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      .map((name) => path.resolve(projectRoot, name)),
  );

  return candidates.some((candidate) => {
    if (!isSuccessfulWrite(candidate)) {
      return false;
    }

    const filePath = candidateFilePath(candidate.args);
    return (
      filePath !== undefined &&
      contextFilePaths.has(resolveCandidatePath(filePath, projectRoot))
    );
  });
}

async function rebuildWrittenMemoryIndexes(
  candidates: readonly MemoryWriteCandidate[],
  projectRoot: string,
  owner?: ProjectMemoryOwner,
  options?: Pick<RefreshMemoryAfterWriteOptions, 'logContext'>,
): Promise<void> {
  let wroteProjectMemory = false;
  let wroteUserMemory = false;

  for (const candidate of candidates) {
    for (const scope of classifySuccessfulCallMemoryScopes(
      candidate,
      projectRoot,
      owner,
    )) {
      wroteProjectMemory ||= scope === 'project';
      wroteUserMemory ||= scope === 'user';
    }
  }

  await Promise.all([
    wroteProjectMemory
      ? rebuildManagedAutoMemoryIndex(projectRoot, owner).catch(
          (err: unknown) => {
            debugLogger.warn(
              `${logPrefix(options)}rebuildManagedAutoMemoryIndex failed: ${err}`,
            );
          },
        )
      : Promise.resolve(),
    wroteUserMemory
      ? rebuildUserAutoMemoryIndex().catch((err: unknown) => {
          debugLogger.warn(
            `${logPrefix(options)}rebuildUserAutoMemoryIndex failed: ${err}`,
          );
        })
      : Promise.resolve(),
  ]);
}

export async function refreshMemoryInstruction(
  config: Config,
  options?: Pick<RefreshMemoryAfterWriteOptions, 'logContext'>,
): Promise<void> {
  try {
    await config.refreshHierarchicalMemory();
  } catch (err) {
    debugLogger.warn(
      `${logPrefix(options)}refreshHierarchicalMemory failed: ${err}`,
    );
  }

  try {
    await config.getLlmClient()?.refreshSystemInstruction();
  } catch (err) {
    debugLogger.warn(
      `${logPrefix(options)}refreshSystemInstruction failed: ${err}`,
    );
  }
}

export async function refreshMemoryAfterManagedWrite(
  config: Config,
  candidates: readonly MemoryWriteCandidate[],
  options: RefreshMemoryAfterWriteOptions = {},
): Promise<boolean> {
  try {
    if (typeof config.isManagedMemoryAvailable !== 'function') {
      return false;
    }
    if (!config.isManagedMemoryAvailable()) {
      return false;
    }

    const projectRoot = config.getProjectRoot();
    const owner = config.getProjectMemoryOwner?.();
    if (!didWriteManagedMemory(candidates, projectRoot, owner)) {
      return false;
    }

    await rebuildWrittenMemoryIndexes(candidates, projectRoot, owner, options);

    await refreshMemoryInstruction(config, options);
    return true;
  } catch (err) {
    debugLogger.warn(
      `${logPrefix(options)}refreshMemoryAfterManagedWrite failed: ${err}`,
    );
    return false;
  }
}
