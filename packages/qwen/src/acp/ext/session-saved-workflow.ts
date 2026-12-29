/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  createWorkflowRegistryFromConfig,
  getConfigHomeDir,
  getProjectWorkflowsDir,
  parseWorkflowScript,
  resolveWorkflowsEnabled,
  runLogger,
  type WorkflowMeta,
  type WorkflowRegistrySource,
} from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';

type WorkflowRegistryConfigHost = Parameters<
  typeof createWorkflowRegistryFromConfig
>[0];

type EnabledPluginEntry = NonNullable<
  ReturnType<NonNullable<WorkflowRegistryConfigHost['getEnabledPlugins']>>
>[number];

const STATUS_SCHEMA_VERSION = 1 as const;
const MISSING_META_BLOCK_RE =
  /`export const meta = \{ name, description, phases \}` must be the FIRST statement/;
const META_DECL_PREFIX_RE = /^\s*export\s+const\s+meta\b/;

export type ServeSavedWorkflowSource = 'project' | 'user' | 'extension';

export interface SavedWorkflowMetaWire {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

export interface SessionSavedWorkflowDetailWire {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  source: ServeSavedWorkflowSource;
  scriptPath: string;
  script: string;
  meta: SavedWorkflowMetaWire | null;
  metaError?: string;
}

export interface SessionSavedWorkflowStatusWire {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  workflow: SessionSavedWorkflowDetailWire | null;
}

export interface WorkflowRegistryLike {
  resolve(name: string): Promise<{
    script: string;
    source: WorkflowRegistrySource | 'inline' | 'path';
    scriptPath?: string;
  }>;
}

export interface SessionSavedWorkflowHost {
  isLive(sessionId: string): boolean;
  getWorkspaceCwd(sessionId: string): string;
  getProjectRoot?(sessionId: string): string;
  isTrusted(workspaceCwd: string): boolean;
  getWorkflowConfig(sessionId: string): WorkflowRegistryConfigHost | undefined;
  isWorkflowsEnabled?(): boolean;
  isWorkflowToolAvailable?(sessionId: string): boolean;
  createRegistry?(config: WorkflowRegistryConfigHost): WorkflowRegistryLike;
}

function isSavedWorkflowTrusted(
  sessionId: string,
  host: Pick<
    SessionSavedWorkflowHost,
    'getWorkspaceCwd' | 'getProjectRoot' | 'isTrusted' | 'getWorkflowConfig'
  >,
): boolean {
  const cwd = host.getWorkspaceCwd(sessionId);
  if (!host.isTrusted(cwd)) return false;
  const projectRoot =
    host.getProjectRoot?.(sessionId) ??
    host.getWorkflowConfig(sessionId)?.getSessionArtifactProjectRoot?.();
  return !projectRoot || projectRoot === cwd || host.isTrusted(projectRoot);
}

function isWithinRealRoot(
  realTarget: string,
  realRoot: string,
  allowEqual = false,
): boolean {
  const rel = path.relative(realRoot, realTarget);
  if (rel === '') return allowEqual;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

interface RootInspection {
  readonly allowSource: boolean;
  readonly realDir?: string;
}

async function inspectWorkflowDirRoot(
  dir: string,
  containingRoot?: string,
): Promise<RootInspection> {
  let stat;
  try {
    stat = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { allowSource: true };
    }
    return { allowSource: false };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { allowSource: false };
  }
  try {
    const realDir = await realpath(dir);
    if (containingRoot) {
      const realContaining = await realpath(containingRoot);
      if (!isWithinRealRoot(realDir, realContaining)) {
        return { allowSource: false };
      }
    }
    return { allowSource: true, realDir };
  } catch {
    return { allowSource: false };
  }
}

async function inspectPluginWorkflowPath(
  candidatePath: string,
  realPluginRoot: string,
): Promise<{ allow: boolean; realPath?: string; isFile?: boolean }> {
  let stat;
  try {
    stat = await lstat(candidatePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { allow: false };
    }
    return { allow: false };
  }
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
    return { allow: false };
  }
  try {
    const realTarget = await realpath(candidatePath);
    if (!isWithinRealRoot(realTarget, realPluginRoot, true)) {
      return { allow: false };
    }
    return { allow: true, realPath: realTarget, isFile: stat.isFile() };
  } catch {
    return { allow: false };
  }
}

async function buildSafeWorkflowRegistry(
  config: WorkflowRegistryConfigHost,
): Promise<{
  registry: WorkflowRegistryLike;
  allowedRootsBySource: {
    project: string[];
    user: string[];
    pluginDirs: string[];
    pluginFiles: string[];
  };
}> {
  const projectRoot = config.getSessionArtifactProjectRoot();
  const projectDir = getProjectWorkflowsDir(projectRoot);
  const userDir = path.join(getConfigHomeDir(), 'workflows');

  const [projectCheck, userCheck] = await Promise.all([
    inspectWorkflowDirRoot(projectDir, projectRoot),
    inspectWorkflowDirRoot(userDir),
  ]);

  const pluginDirs: string[] = [];
  const pluginFiles: string[] = [];
  const rawPlugins = config.getEnabledPlugins?.() ?? [];
  const safePlugins: EnabledPluginEntry[] = [];

  for (const plugin of rawPlugins) {
    if (plugin.enabled === false) continue;
    let realPluginRoot: string;
    try {
      const pluginStat = await lstat(plugin.path);
      if (pluginStat.isSymbolicLink() || !pluginStat.isDirectory()) continue;
      realPluginRoot = await realpath(plugin.path);
    } catch {
      continue;
    }

    const declaredPaths = [
      ...(plugin.workflowsPath ? [plugin.workflowsPath] : []),
      ...(plugin.workflowsPaths ?? []),
      ...(plugin.manifest?.workflowsPath
        ? [plugin.manifest.workflowsPath]
        : []),
      ...(plugin.manifest?.workflowsPaths ?? []),
    ];

    if (declaredPaths.length === 0) {
      const defaultDir = path.join(plugin.path, 'workflows');
      const check = await inspectWorkflowDirRoot(defaultDir, plugin.path);
      if (!check.allowSource) continue;
      if (check.realDir) pluginDirs.push(check.realDir);
      safePlugins.push(plugin);
      continue;
    }

    const filteredPaths: string[] = [];
    for (const relOrAbs of declaredPaths) {
      const resolvedPath = path.isAbsolute(relOrAbs)
        ? relOrAbs
        : path.resolve(plugin.path, relOrAbs);
      const check = await inspectPluginWorkflowPath(
        resolvedPath,
        realPluginRoot,
      );
      if (!check.allow || !check.realPath) continue;
      filteredPaths.push(resolvedPath);
      if (check.isFile) {
        pluginFiles.push(check.realPath);
      } else {
        pluginDirs.push(check.realPath);
      }
    }
    if (filteredPaths.length === 0) continue;
    safePlugins.push({
      ...plugin,
      workflowsPath: undefined,
      workflowsPaths: filteredPaths,
      manifest: plugin.manifest
        ? {
            ...plugin.manifest,
            workflowsPath: undefined,
            workflowsPaths: undefined,
          }
        : undefined,
    });
  }

  const guardedConfig: WorkflowRegistryConfigHost = {
    getSessionArtifactProjectRoot: () => projectRoot,
    isAgentSourceAllowed: (source) => {
      if (config.isAgentSourceAllowed?.(source) === false) return false;
      return source === 'project'
        ? projectCheck.allowSource
        : userCheck.allowSource;
    },
    ...(config.getEnabledPlugins
      ? { getEnabledPlugins: () => safePlugins }
      : {}),
  };

  return {
    registry: createWorkflowRegistryFromConfig(guardedConfig),
    allowedRootsBySource: {
      project: projectCheck.realDir ? [projectCheck.realDir] : [],
      user: userCheck.realDir ? [userCheck.realDir] : [],
      pluginDirs,
      pluginFiles,
    },
  };
}

async function isResolvedScriptContained(
  scriptPath: string,
  source: WorkflowRegistrySource,
  allowedRoots: {
    project: string[];
    user: string[];
    pluginDirs: string[];
    pluginFiles: string[];
  },
): Promise<boolean> {
  if (source === 'built-in') return true;
  try {
    const stat = await lstat(scriptPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const realScript = await realpath(scriptPath);
    if (source === 'project') {
      return allowedRoots.project.some((root) =>
        isWithinRealRoot(realScript, root),
      );
    }
    if (source === 'user') {
      return allowedRoots.user.some((root) =>
        isWithinRealRoot(realScript, root),
      );
    }
    return (
      allowedRoots.pluginFiles.some((file) => file === realScript) ||
      allowedRoots.pluginDirs.some((root) => isWithinRealRoot(realScript, root))
    );
  } catch {
    return false;
  }
}

export function mapWorkflowRegistrySource(
  source: WorkflowRegistrySource | 'inline' | 'path',
): ServeSavedWorkflowSource | undefined {
  switch (source) {
    case 'project':
      return 'project';
    case 'user':
      return 'user';
    case 'plugin':
    case 'built-in':
      return 'extension';
    default:
      return undefined;
  }
}

export function projectSavedWorkflowMeta(
  meta: WorkflowMeta,
): SavedWorkflowMetaWire {
  return {
    name: meta.name,
    description: meta.description,
    ...(meta.whenToUse !== undefined ? { whenToUse: meta.whenToUse } : {}),
    ...(meta.phases && meta.phases.length > 0
      ? {
          phases: meta.phases.map((phase) => ({
            title: phase.title,
            ...(phase.detail !== undefined ? { detail: phase.detail } : {}),
            ...(phase.model !== undefined ? { model: phase.model } : {}),
          })),
        }
      : {}),
  };
}

export async function handleSessionSavedWorkflow(
  params: Record<string, unknown>,
  host: SessionSavedWorkflowHost,
): Promise<Record<string, unknown>> {
  const rawSessionId = params['sessionId'];
  if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing sessionId');
  }
  const name = params['name'];
  if (typeof name !== 'string' || name.length === 0) {
    throw RequestError.invalidParams(undefined, 'Invalid or missing name');
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }

  const envelope = (
    workflow: SessionSavedWorkflowDetailWire | null,
  ): Record<string, unknown> =>
    ({
      v: STATUS_SCHEMA_VERSION,
      sessionId,
      name,
      workflow,
    }) satisfies SessionSavedWorkflowStatusWire;

  const enabled = host.isWorkflowsEnabled
    ? host.isWorkflowsEnabled()
    : process.env['QWEN_CODE_DISABLE_WORKFLOWS'] !== '1' &&
      resolveWorkflowsEnabled();
  if (
    !enabled ||
    host.isWorkflowToolAvailable?.(sessionId) === false ||
    !isSavedWorkflowTrusted(sessionId, host)
  ) {
    return envelope(null);
  }

  const config = host.getWorkflowConfig(sessionId);
  if (!config) {
    return envelope(null);
  }
  const configWithToolGate = config as WorkflowRegistryConfigHost & {
    isWorkflowToolAvailable?: () => boolean;
  };
  if (configWithToolGate.isWorkflowToolAvailable?.() === false) {
    return envelope(null);
  }

  let resolved: Awaited<ReturnType<WorkflowRegistryLike['resolve']>>;
  let allowedRoots:
    | {
        project: string[];
        user: string[];
        pluginDirs: string[];
        pluginFiles: string[];
      }
    | undefined;
  try {
    if (host.createRegistry) {
      const registry = host.createRegistry(config);
      resolved = await registry.resolve(name);
    } else {
      const safe = await buildSafeWorkflowRegistry(config);
      allowedRoots = safe.allowedRootsBySource;
      resolved = await safe.registry.resolve(name);
    }
  } catch (error) {
    runLogger.warn(
      `[session-saved-workflow] failed to resolve workflow "${name}" for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return envelope(null);
  }

  const source = mapWorkflowRegistrySource(resolved.source);
  if (!source) {
    return envelope(null);
  }

  if (
    allowedRoots &&
    resolved.source !== 'built-in' &&
    resolved.source !== 'inline' &&
    resolved.source !== 'path' &&
    resolved.scriptPath
  ) {
    const contained = await isResolvedScriptContained(
      resolved.scriptPath,
      resolved.source,
      allowedRoots,
    );
    if (!contained) {
      runLogger.warn(
        `[session-saved-workflow] refused symlinked or out-of-root workflow "${name}" at "${resolved.scriptPath}" for session ${sessionId}`,
      );
      return envelope(null);
    }
  }

  let meta: SavedWorkflowMetaWire | null = null;
  let metaError: string | undefined;
  try {
    meta = projectSavedWorkflowMeta(parseWorkflowScript(resolved.script).meta);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      !MISSING_META_BLOCK_RE.test(message) &&
      (META_DECL_PREFIX_RE.test(resolved.script) || /\bmeta\b/i.test(message))
    ) {
      metaError = message;
    }
  }

  return envelope({
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    name,
    source,
    scriptPath:
      resolved.scriptPath ??
      (resolved.source === 'built-in' ? `built-in:${name}` : ''),
    script: resolved.script,
    meta,
    ...(metaError !== undefined ? { metaError } : {}),
  });
}
