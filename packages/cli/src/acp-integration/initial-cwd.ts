/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  materializeLazyCdTarget,
  untrustedDeferredLazyCdTarget,
} from './acp-agent-lazy-cd.js';
import type {
  Config,
  ConfigInitializeOptions,
} from '@qwen-code/qwen-code-core';
import type { SessionExecutionEngine } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import {
  SESSION_AUTOMATIC_MEMORY_META_KEY,
  SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
import { isReservedStandaloneSessionSourceType } from '@qwen-code/acp-bridge/sessionSource';
import {
  SESSION_INITIAL_CWD_META_KEY,
  WORKTREE_MCP_DEFER_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../runtime/agent-session-source.js';
import { loadTrustedFolders } from '../config/trustedFolders.js';
import type { LoadedSettings } from '../config/settings.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates and canonicalizes a daemon-supplied initial working directory for
 * `session/new` so worktree sessions can initialize once directly in their
 * target checkout while keeping storage and admission ownership on `workspaceCwd`.
 *
 * Mirrors the path, containment, and folder-trust checks enforced by
 * `qwen/control/session/cd`.
 */
export async function resolveInitialSessionWorkingDir(options: {
  meta: unknown;
  workspaceCwd: string;
  settings: LoadedSettings;
  trustedManagedParent: boolean;
  executionEngine?: SessionExecutionEngine;
  provisionalStandalone: boolean;
  agentHostReadOnly: boolean;
}): Promise<string | undefined> {
  if (!options.trustedManagedParent || !isPlainRecord(options.meta)) {
    return undefined;
  }
  const raw = options.meta[SESSION_INITIAL_CWD_META_KEY];
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainRecord(raw)) {
    throw RequestError.invalidParams(
      undefined,
      `\`_meta["${SESSION_INITIAL_CWD_META_KEY}"]\` must be an object`,
    );
  }
  if (
    options.executionEngine === 'managed' ||
    options.provisionalStandalone ||
    options.agentHostReadOnly
  ) {
    throw RequestError.invalidParams(
      undefined,
      `\`_meta["${SESSION_INITIAL_CWD_META_KEY}"]\` is not supported for this session type`,
    );
  }

  const rawPath = raw['path'];
  if (
    typeof rawPath !== 'string' ||
    rawPath.trim().length === 0 ||
    rawPath.includes('\0')
  ) {
    throw RequestError.invalidParams(
      undefined,
      `\`_meta["${SESSION_INITIAL_CWD_META_KEY}"].path\` must be a non-empty path`,
    );
  }

  const rawAllowedRoots = raw['allowedRoots'];
  let allowedRoots: string[] | undefined;
  if (rawAllowedRoots !== undefined) {
    if (
      !Array.isArray(rawAllowedRoots) ||
      rawAllowedRoots.length === 0 ||
      !rawAllowedRoots.every(
        (root): root is string =>
          typeof root === 'string' &&
          root.trim().length > 0 &&
          !root.includes('\0'),
      )
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`_meta["${SESSION_INITIAL_CWD_META_KEY}"].allowedRoots\` must be a non-empty array of paths`,
      );
    }
    allowedRoots = rawAllowedRoots;
  }

  const canonicalWorkspace = await fs
    .realpath(options.workspaceCwd)
    .catch(() => path.resolve(options.workspaceCwd));
  const folderTrustEnabled =
    options.settings.merged.security?.folderTrust?.enabled ?? false;
  const trustedFolders = folderTrustEnabled ? loadTrustedFolders() : undefined;
  const targetPath = path.resolve(options.workspaceCwd, rawPath);
  let stats;
  try {
    stats = await fs.stat(targetPath);
  } catch {
    if (trustedFolders) {
      const untrustedTarget = await untrustedDeferredLazyCdTarget(
        targetPath,
        (candidate) => trustedFolders.isPathTrusted(candidate) === true,
      );
      if (untrustedTarget && untrustedTarget !== canonicalWorkspace) {
        throw new RequestError(
          -32001,
          `Directory not trusted: ${untrustedTarget}`,
          { errorKind: 'directory_not_trusted', path: untrustedTarget },
        );
      }
    }
    let materialized = false;
    try {
      materialized = await materializeLazyCdTarget(
        targetPath,
        targetPath,
        allowedRoots,
      );
    } catch (error) {
      throw new RequestError(
        -32603,
        `Failed to materialize directory: ${
          error instanceof Error ? error.message : String(error)
        }`,
        {
          errorKind: 'directory_materialization_failed',
          path: targetPath,
        },
      );
    }
    if (materialized) {
      stats = await fs.stat(targetPath).catch(() => undefined);
    }
    if (!stats) {
      throw new RequestError(-32002, `Directory not found: ${targetPath}`, {
        errorKind: 'directory_not_found',
        path: targetPath,
      });
    }
  }
  if (!stats.isDirectory()) {
    throw new RequestError(-32002, `Not a directory: ${targetPath}`, {
      errorKind: 'directory_not_found',
      path: targetPath,
    });
  }

  let canonicalPath: string;
  try {
    canonicalPath = await fs.realpath(targetPath);
  } catch {
    throw new RequestError(-32002, `Directory not found: ${targetPath}`, {
      errorKind: 'directory_not_found',
      path: targetPath,
    });
  }

  if (allowedRoots !== undefined) {
    const canonicalRoots = await Promise.all(
      allowedRoots.map((root) =>
        fs.realpath(root).catch(() => path.resolve(root)),
      ),
    );
    const contained = canonicalRoots.some((root) => {
      const rel = path.relative(root, canonicalPath);
      return (
        rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
      );
    });
    if (!contained) {
      throw new RequestError(
        -32004,
        `Path outside allowed roots: ${canonicalPath}`,
        { errorKind: 'containment_violation', path: canonicalPath },
      );
    }
  }

  if (canonicalPath !== canonicalWorkspace && trustedFolders) {
    if (trustedFolders.isPathTrusted(canonicalPath) !== true) {
      throw new RequestError(
        -32001,
        `Directory not trusted: ${canonicalPath}`,
        { errorKind: 'directory_not_trusted', path: canonicalPath },
      );
    }
  }

  return canonicalPath;
}

export async function resolveNewSessionCwdOptions(
  params: { cwd: string; _meta?: unknown },
  settings: LoadedSettings,
  trustedManagedParent: boolean,
  executionEngine: SessionExecutionEngine | undefined,
  sourceType: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{
  initialWorkingDir?: string;
  initializeOptions?: ConfigInitializeOptions;
}> {
  const initialWorkingDir = await resolveRestoreCwd(
    params,
    settings,
    trustedManagedParent,
    executionEngine,
    sourceType,
  );
  const deferMcpDiscovery =
    initialWorkingDir === undefined &&
    isPlainRecord(params._meta) &&
    params._meta[WORKTREE_MCP_DEFER_META_KEY] === true;
  const initializeOptions =
    signal || deferMcpDiscovery
      ? {
          ...(signal ? { signal } : {}),
          ...(deferMcpDiscovery ? { skipMcpDiscovery: true } : {}),
        }
      : undefined;
  return { initialWorkingDir, initializeOptions };
}

export function resolveRestoreCwd(
  params: { cwd: string; _meta?: unknown },
  settings: LoadedSettings,
  trustedManagedParent: boolean,
  executionEngine: SessionExecutionEngine | undefined,
  sourceType: string | undefined,
): Promise<string | undefined> {
  return resolveInitialSessionWorkingDir({
    meta: params._meta,
    workspaceCwd: params.cwd,
    settings,
    trustedManagedParent,
    executionEngine,
    provisionalStandalone: isReservedStandaloneSessionSourceType(sourceType),
    agentHostReadOnly: sourceType === AGENT_HOST_SESSION_SOURCE_TYPE,
  });
}

export function assertConfigAllowed(
  config: Config,
  initialWorkingDir: string | undefined,
): void {
  if (!initialWorkingDir) return;
  if (config.isRestrictiveSandbox()) {
    throw new RequestError(-32003, 'Restrictive sandbox mode active', {
      errorKind: 'restrictive_sandbox',
    });
  }
  if (config.getShellExecutionSandbox?.()) {
    throw RequestError.invalidParams(
      { errorKind: 'unsupported_operation' },
      `\`_meta["${SESSION_INITIAL_CWD_META_KEY}"]\` is unavailable with tools.executionSandbox`,
    );
  }
  if (config.getExecutionEnvironment?.()) {
    throw RequestError.invalidParams(
      undefined,
      `\`_meta["${SESSION_INITIAL_CWD_META_KEY}"]\` is not supported with a remote execution environment`,
    );
  }
}

export function responseMeta(
  config: Config,
  initialWorkingDir: string | undefined,
): { _meta?: Record<string, unknown> } {
  const generatedUi = config.getBundledGeneratedUiStatus?.();
  const automaticMemory = config.getEffectiveAutomaticMemory?.();
  const automaticMemoryOptOut = config.getAutomaticMemoryPolicy?.() === 'off';
  if (
    !generatedUi &&
    automaticMemory === undefined &&
    !automaticMemoryOptOut &&
    initialWorkingDir === undefined
  ) {
    return {};
  }
  return {
    _meta: {
      ...(generatedUi ? { generatedUi } : {}),
      ...(automaticMemory !== undefined
        ? { [SESSION_AUTOMATIC_MEMORY_META_KEY]: automaticMemory }
        : {}),
      ...(automaticMemoryOptOut
        ? { [SESSION_AUTOMATIC_MEMORY_OPT_OUT_META_KEY]: true }
        : {}),
      ...(initialWorkingDir !== undefined
        ? { [SESSION_INITIAL_CWD_META_KEY]: initialWorkingDir }
        : {}),
    },
  };
}

export function withMeta<T extends { _meta?: Record<string, unknown> | null }>(
  response: T,
  config: Config,
  initialWorkingDir: string | undefined,
): T {
  if (initialWorkingDir === undefined) return response;
  const extra = responseMeta(config, initialWorkingDir)._meta;
  if (!extra) return response;
  return {
    ...response,
    _meta: {
      ...(response._meta && typeof response._meta === 'object'
        ? response._meta
        : {}),
      ...extra,
    },
  };
}
