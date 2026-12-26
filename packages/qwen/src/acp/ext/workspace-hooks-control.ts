/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/core';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import stripJsonComments from 'strip-json-comments';

export const HOOK_APPROVALS_FILENAME = 'hookApprovals.json';

export type HookApprovalDecision = 'approve' | 'reject';
export type HookApprovalStatus = 'approved' | 'rejected';

export interface HookApprovalRecord {
  readonly hash: string;
  readonly status: HookApprovalStatus;
}

export interface WorkspaceHooksControlHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  defaultCwd?: () => string;
  getApprovalsPath?: () => string;
}

export function normalizeProjectRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  return os.platform() === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getHookApprovalsPath(): string {
  return (
    process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] ||
    path.join(getGlobalQwenDirLite(), HOOK_APPROVALS_FILENAME)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseRawHookApprovalsObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stripJsonComments(raw));
  if (!isRecord(parsed)) {
    throw new Error('hookApprovals.json must be a JSON object.');
  }
  return parsed;
}

function extractValidHookApprovals(
  rawObject: Record<string, unknown>,
): Record<string, HookApprovalRecord> {
  const result: Record<string, HookApprovalRecord> = {};
  for (const [key, value] of Object.entries(rawObject)) {
    if (
      isRecord(value) &&
      typeof value['hash'] === 'string' &&
      (value['status'] === 'approved' || value['status'] === 'rejected')
    ) {
      result[key] = { hash: value['hash'], status: value['status'] };
    }
  }
  return result;
}

export async function readHookApprovals(
  filePath = getHookApprovalsPath(),
): Promise<Record<string, HookApprovalRecord>> {
  try {
    return extractValidHookApprovals(
      parseRawHookApprovalsObject(await readFile(filePath, 'utf8')),
    );
  } catch {
    return {};
  }
}

async function readRawHookApprovalsForWrite(
  filePath: string,
): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
  return parseRawHookApprovalsObject(raw);
}

export async function persistHookApproval(
  projectRoot: string,
  status: HookApprovalStatus,
  hash: string,
  filePath = getHookApprovalsPath(),
): Promise<void> {
  const normalizedRoot = normalizeProjectRoot(projectRoot);
  const existingRaw = await readRawHookApprovalsForWrite(filePath);
  const existingValid = extractValidHookApprovals(existingRaw);
  if (
    existingValid[normalizedRoot]?.hash === hash &&
    existingValid[normalizedRoot]?.status === status
  ) {
    return;
  }
  const next: Record<string, unknown> = {
    ...existingRaw,
    [normalizedRoot]: { hash, status },
  };
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(tempPath, 0o600);
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

function resolveSessionWorkspaceRoot(config: Config): string | undefined {
  const root =
    config.getSessionArtifactProjectRoot?.() ??
    config.getTargetDir?.() ??
    config.getWorkingDir?.();
  return typeof root === 'string' && root.length > 0 ? root : undefined;
}

function collectMatchingConfigs(
  cwd: string | undefined,
  host: WorkspaceHooksControlHost,
): { readonly targetRoot: string; readonly configs: Config[] } {
  const normalizedTarget = cwd ? normalizeProjectRoot(cwd) : undefined;
  const configs: Config[] = [];

  for (const sessionId of host.getActiveSessionIds()) {
    let config: Config | undefined;
    try {
      config = host.getSessionConfig(sessionId);
    } catch {
      continue;
    }
    if (!config) continue;
    const sessionRoot = resolveSessionWorkspaceRoot(config);
    if (normalizedTarget) {
      if (!sessionRoot) continue;
      if (normalizeProjectRoot(sessionRoot) !== normalizedTarget) continue;
    }
    if (!configs.includes(config)) configs.push(config);
  }

  const targetRoot =
    normalizedTarget ??
    normalizeProjectRoot(host.defaultCwd?.() ?? process.cwd());
  return { targetRoot, configs };
}

function syncAllHooksDisabled(config: Config): void {
  if (typeof config.setAllHooksDisabled !== 'function') return;
  const merged = (config.getLoadedSettings?.()?.merged ??
    config.getSettings?.()) as
    | { disableAllHooks?: unknown; hooksConfig?: { enabled?: unknown } }
    | undefined;
  if (!merged) return;
  const disabled =
    merged.disableAllHooks === true || merged.hooksConfig?.enabled === false;
  config.setAllHooksDisabled(disabled);
}

async function reloadConfigHooks(
  config: Config,
  suppressProjectHooks: boolean,
): Promise<void> {
  await config.reloadHooks?.('manual');
  syncAllHooksDisabled(config);
  if (suppressProjectHooks) {
    config.updateHookDefinitions?.({ projectHooks: {} });
    await config.getHookSystem?.()?.initialize({ emitToFeed: false });
  }
}

function readOptionalCwd(params: Record<string, unknown>): string | undefined {
  const raw = params['cwd'];
  return typeof raw === 'string' && raw.trim().length > 0
    ? raw.trim()
    : undefined;
}

export async function handleProjectHooksApprove(
  params: Record<string, unknown>,
  host: WorkspaceHooksControlHost,
  decisionOverrides?: Map<string, HookApprovalDecision>,
): Promise<{ decision: HookApprovalDecision; reloaded: boolean }> {
  const decision = params['decision'];
  if (decision !== 'approve' && decision !== 'reject') {
    throw RequestError.invalidParams(
      undefined,
      'decision must be approve or reject.',
    );
  }
  const decisionHash = params['hash'];
  if (
    decisionHash !== undefined &&
    (typeof decisionHash !== 'string' || decisionHash.trim().length === 0)
  ) {
    throw RequestError.invalidParams(
      undefined,
      'hash must be a non-empty hash string from the approval status.',
    );
  }

  const cwd = readOptionalCwd(params);
  const { targetRoot, configs } = collectMatchingConfigs(cwd, host);
  const status: HookApprovalStatus =
    decision === 'approve' ? 'approved' : 'rejected';

  if (typeof decisionHash === 'string') {
    await persistHookApproval(
      targetRoot,
      status,
      decisionHash,
      host.getApprovalsPath?.(),
    );
  }

  const affectedRoots = new Set<string>([targetRoot]);
  for (const config of configs) {
    const sessionRoot = resolveSessionWorkspaceRoot(config);
    if (sessionRoot) affectedRoots.add(normalizeProjectRoot(sessionRoot));
  }
  for (const root of affectedRoots) {
    decisionOverrides?.set(root, decision);
  }

  const results = await Promise.allSettled(
    configs.map((config) => reloadConfigHooks(config, decision === 'reject')),
  );
  const reloaded = results.every((result) => result.status === 'fulfilled');
  return { decision, reloaded };
}

export async function handleWorkspaceHooksReload(
  params: Record<string, unknown>,
  host: WorkspaceHooksControlHost,
  decisionOverrides?: ReadonlyMap<string, HookApprovalDecision>,
): Promise<{ reloaded: boolean }> {
  const cwd = readOptionalCwd(params);
  const { targetRoot, configs } = collectMatchingConfigs(cwd, host);
  if (configs.length === 0) {
    return { reloaded: true };
  }

  const approvals = await readHookApprovals(host.getApprovalsPath?.());
  const results = await Promise.allSettled(
    configs.map((config) => {
      const sessionRoot = resolveSessionWorkspaceRoot(config);
      const rootKey = sessionRoot
        ? normalizeProjectRoot(sessionRoot)
        : targetRoot;
      const override = decisionOverrides?.get(rootKey);
      const suppressed =
        override !== undefined
          ? override === 'reject'
          : approvals[rootKey]?.status === 'rejected';
      return reloadConfigHooks(config, suppressed);
    }),
  );
  return {
    reloaded: results.every((result) => result.status === 'fulfilled'),
  };
}
