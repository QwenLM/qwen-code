/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared input check flows for the file tools.
 *
 * Read, Glob and Grep are the same read-shaped check; Write, Edit and
 * NotebookEdit are the same write-shaped check. Each tool keeps its own
 * checker entry under `checkers/`; the flow they share lives here.
 *
 * Both are thin: they find the path in their tool's input shape and hand it to
 * the path pipeline in `filesystem-permissions/filesystem.ts`, which owns rule
 * matching, the workspace boundary, symlink resolution and the dangerous-path
 * safety net.
 *
 * The tool-level rules are applied first, so a bare `Read` or `Edit` rule settles
 * the call without any path being examined.
 */

import type { ToolCheckContext } from '../../permissions/manager/decision/index.js';
import {
  checkReadPermissionForPathAsync,
  checkWritePermissionForPathAsync,
  getPathsForPermissionCheck,
  getPathsForPermissionCheckAsync,
} from '../filesystem-permissions/filesystem.js';
import { runLogger } from '../../utils/runLogger.js';
import type {
  PathPermissionContext,
  ToolPermissionReason,
} from './checker-reasons.js';
import { isManagedAsk, type ToolPermissionResult } from './rule-precedence.js';
import { stringField } from './content-checkers.js';

/**
 * Evidence line for the six file tools: the raw path fields the model sent,
 * the cwd they are judged against, and the symlink-resolved path set the
 * pipeline actually checks. Pairs with the `[permission-check]` verdict line
 * emitted by withCheckLog; read together they expose path-resolution drift.
 */
export function logCheckedPaths(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
  rawFields: readonly string[],
  resolveField?: string,
  resolvedPath?: string,
): void {
  const raw: Record<string, unknown> = {};
  for (const field of rawFields) {
    const value = stringField(input, field);
    if (value !== undefined) {
      raw[field] = value;
    }
  }
  const pathToResolve =
    resolvedPath ??
    (resolveField ? stringField(input, resolveField) : undefined);
  const resolved = pathToResolve
    ? getPathsForPermissionCheck(pathToResolve, ctx.cwd)
    : [];
  runLogger.log(
    `[permission-path] ${toolName} raw=${JSON.stringify(raw)}` +
      ` cwd=${JSON.stringify(ctx.cwd)} resolved=${JSON.stringify(resolved)}`,
  );
}

/**
 * Async counterpart of logCheckedPaths. Returns the resolved path set so the
 * following permission check can reuse it instead of resolving the same path a
 * second time (each resolution can be a network round trip on Windows).
 */
export async function logCheckedPathsAsync(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
  rawFields: readonly string[],
  resolveField?: string,
  resolvedPath?: string,
): Promise<readonly string[] | undefined> {
  const raw: Record<string, unknown> = {};
  for (const field of rawFields) {
    const value = stringField(input, field);
    if (value !== undefined) {
      raw[field] = value;
    }
  }
  const pathToResolve =
    resolvedPath ??
    (resolveField ? stringField(input, resolveField) : undefined);
  const resolved = pathToResolve
    ? await getPathsForPermissionCheckAsync(pathToResolve, ctx.cwd)
    : [];
  runLogger.log(
    `[permission-path] ${toolName} raw=${JSON.stringify(raw)}` +
      ` cwd=${JSON.stringify(ctx.cwd)} resolved=${JSON.stringify(resolved)}`,
  );
  return pathToResolve ? resolved : undefined;
}

// Only file tools consume aliases. Keep the session cwd, Shell policy and
// additionalDirectories visible to other tools exactly as supplied.
async function fileContext(
  ctx: ToolCheckContext<ToolPermissionReason>,
): Promise<PathPermissionContext> {
  if (!ctx.directoryTargets) return ctx;
  const aliases = new Map<string, string>();
  for (const [dir, pending] of ctx.directoryTargets) {
    const target = await pending;
    if (target) aliases.set(dir, target);
  }
  return aliases.size ? { ...ctx, workspaceAliases: aliases } : ctx;
}

export async function checkReadToolInputAsync(
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
  precomputedPaths?: readonly string[],
): Promise<ToolPermissionResult> {
  const filePath =
    stringField(input, 'file_path') ?? stringField(input, 'path');
  if (!filePath) {
    let managedAsk: ToolPermissionResult | undefined;
    for (const root of [ctx.cwd, ...ctx.additionalDirectories]) {
      const decision = await checkReadPermissionForPathAsync(
        root,
        ctx,
        ctx.cwd,
      );
      if (decision.kind === 'deny') {
        return decision;
      }
      if (isManagedAsk(decision)) managedAsk ??= decision;
    }
    if (managedAsk) return managedAsk;
    return {
      kind: 'allow',
      extra: { decisionPoint: 'fs_read.no_path.allow' },
    };
  }

  return checkReadPermissionForPathAsync(
    filePath,
    await fileContext(ctx),
    ctx.cwd,
    undefined,
    precomputedPaths,
  );
}

export async function checkWriteToolInputAsync(
  input: Record<string, unknown>,
  ctx: ToolCheckContext<ToolPermissionReason>,
  precomputedPaths?: readonly string[],
): Promise<ToolPermissionResult> {
  const filePath =
    stringField(input, 'file_path') ?? stringField(input, 'notebook_path');
  if (!filePath) {
    return {
      kind: 'deny',
      extra: {
        decisionPoint: 'fs_write.no_path.deny',
        denialReason: {
          message: 'No file path was provided, so the write cannot be checked.',
          attribution: { type: 'other', reason: 'write without a path' },
          denialKind: 'permission-rule',
          decisionPoint: 'fs_write.no_path.deny',
        },
      },
    };
  }

  return checkWritePermissionForPathAsync(
    filePath,
    await fileContext(ctx),
    ctx.cwd,
    undefined,
    precomputedPaths,
  );
}
