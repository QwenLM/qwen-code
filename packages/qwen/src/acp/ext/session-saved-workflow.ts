/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import {
  createWorkflowRegistryFromConfig,
  parseWorkflowScript,
  resolveWorkflowsEnabled,
  runLogger,
  type WorkflowMeta,
  type WorkflowRegistryListResult,
  type WorkflowRegistrySource,
} from '@qwen-code/core';
import { normalizeSessionId } from '../session-id.js';

type WorkflowRegistryConfigHost = Parameters<
  typeof createWorkflowRegistryFromConfig
>[0];

const STATUS_SCHEMA_VERSION = 1 as const;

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

export interface SavedWorkflowSummaryWire {
  name: string;
  source: ServeSavedWorkflowSource;
}

export interface WorkflowRegistryLike {
  resolve(name: string): Promise<{
    script: string;
    source: WorkflowRegistrySource | 'inline' | 'path';
    scriptPath?: string;
  }>;
  listAvailable(): Promise<WorkflowRegistryListResult>;
}

export interface SessionSavedWorkflowHost {
  isLive(sessionId: string): boolean;
  getWorkspaceCwd(sessionId: string): string;
  getProjectRoot?(sessionId: string): string;
  isTrusted(workspaceCwd: string): boolean;
  getWorkflowConfig(sessionId: string): WorkflowRegistryConfigHost | undefined;
  isWorkflowsEnabled?(): boolean;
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

export async function listSessionSavedWorkflows(
  sessionId: string,
  host: Pick<
    SessionSavedWorkflowHost,
    | 'getWorkspaceCwd'
    | 'getProjectRoot'
    | 'isTrusted'
    | 'getWorkflowConfig'
    | 'isWorkflowsEnabled'
    | 'createRegistry'
  >,
): Promise<{
  workflowsEnabled: boolean;
  savedWorkflows: SavedWorkflowSummaryWire[];
}> {
  const enabled =
    (host.isWorkflowsEnabled
      ? host.isWorkflowsEnabled()
      : resolveWorkflowsEnabled()) && isSavedWorkflowTrusted(sessionId, host);
  if (!enabled) {
    return { workflowsEnabled: false, savedWorkflows: [] };
  }
  const config = host.getWorkflowConfig(sessionId);
  if (!config) {
    return { workflowsEnabled: true, savedWorkflows: [] };
  }
  try {
    const registry = host.createRegistry
      ? host.createRegistry(config)
      : createWorkflowRegistryFromConfig(config);
    const { entries, diagnostics } = await registry.listAvailable();
    if (diagnostics.length > 0) {
      runLogger.warn(
        `[session-saved-workflow] listAvailable diagnostics for session ${sessionId}: ${diagnostics
          .map(
            (item) =>
              `${item.scriptPath ?? item.name ?? item.source}: ${item.message}`,
          )
          .join('; ')}`,
      );
    }
    const savedWorkflows: SavedWorkflowSummaryWire[] = [];
    for (const entry of entries) {
      const source = mapWorkflowRegistrySource(entry.source);
      if (!source) continue;
      savedWorkflows.push({ name: entry.name, source });
    }
    return { workflowsEnabled: true, savedWorkflows };
  } catch (error) {
    runLogger.warn(
      `[session-saved-workflow] failed to list saved workflows for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { workflowsEnabled: true, savedWorkflows: [] };
  }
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
    : resolveWorkflowsEnabled();
  if (!enabled || !isSavedWorkflowTrusted(sessionId, host)) {
    return envelope(null);
  }

  const config = host.getWorkflowConfig(sessionId);
  if (!config) {
    return envelope(null);
  }

  let resolved: Awaited<ReturnType<WorkflowRegistryLike['resolve']>>;
  try {
    const registry = host.createRegistry
      ? host.createRegistry(config)
      : createWorkflowRegistryFromConfig(config);
    resolved = await registry.resolve(name);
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

  let meta: SavedWorkflowMetaWire | null = null;
  let metaError: string | undefined;
  try {
    meta = projectSavedWorkflowMeta(parseWorkflowScript(resolved.script).meta);
  } catch (error) {
    metaError = error instanceof Error ? error.message : String(error);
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
