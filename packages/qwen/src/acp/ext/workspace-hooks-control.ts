/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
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
import {
  ConfigSource,
  HOOKS_CONFIG_FIELDS,
  HookEventName,
  isHookEventName,
  type Config,
  type HookConfig,
} from '@qwen-code/core';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import * as dotenv from 'dotenv';
import stripJsonComments from 'strip-json-comments';

export const HOOK_APPROVALS_FILENAME = 'hookApprovals.json';

export type HookApprovalDecision = 'approve' | 'reject';
export type HookApprovalStatus = 'approved' | 'rejected';
export type ProjectHooksRuntimeState = 'approved' | 'suppressed' | 'default';

export interface HookApprovalRecord {
  readonly hash: string;
  readonly status: HookApprovalStatus;
}

export interface HookDecisionOverride {
  readonly decision: HookApprovalDecision;
  readonly blockHash: string | undefined;
  readonly diskSnapshot: string;
}

export interface WorkspaceHooksControlHost {
  getActiveSessionIds(): readonly string[];
  getSessionConfig(sessionId: string): Config | undefined;
  defaultCwd?: () => string;
  getApprovalsPath?: () => string;
}

interface ProjectHooksSubject {
  readonly root: string;
  readonly hooks: Record<string, unknown>;
  readonly env: {
    readonly files: Record<string, Record<string, string> | null>;
    readonly settings: unknown;
  };
  readonly hash: string;
  readonly fromRawWorkspaceFile: boolean;
}

const HOOK_EVENTS = new Set<string>(Object.values(HookEventName));

const projectHooksRuntimeStates = new WeakMap<
  Config,
  ProjectHooksRuntimeState
>();

export function getProjectHooksRuntimeState(
  config: Config,
): ProjectHooksRuntimeState | undefined {
  return projectHooksRuntimeStates.get(config);
}

export function setProjectHooksRuntimeState(
  config: Config,
  state: ProjectHooksRuntimeState,
): void {
  projectHooksRuntimeStates.set(config, state);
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

function isNonBlankHookCommand(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isCommandHookArgs(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function hasExecFormHook(hooks: Record<string, unknown>): boolean {
  return Object.entries(hooks).some(
    ([event, definitions]) =>
      HOOK_EVENTS.has(event) &&
      Array.isArray(definitions) &&
      definitions.some(
        (definition) =>
          isRecord(definition) &&
          Array.isArray(definition['hooks']) &&
          definition['hooks'].some(
            (hook) =>
              isRecord(hook) &&
              isNonBlankHookCommand(hook['command']) &&
              isCommandHookArgs(hook['args']) &&
              typeof hook['type'] === 'string' &&
              (hook['type'] === 'command' ||
                /\$(?:\w+|\{[^}]+\})/.test(hook['type'])),
          ),
      ),
  );
}

function stripPerHookEnabledFlag(eventDefinitions: unknown): unknown {
  if (!Array.isArray(eventDefinitions)) {
    return eventDefinitions;
  }
  return eventDefinitions.map((definition) => {
    if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
      return definition;
    }
    const clonedDef: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(definition)) {
      if (key === 'hooks') {
        clonedDef[key] = (value as unknown[]).map((hook) => {
          if (!isRecord(hook)) return hook;
          const clonedHook: Record<string, unknown> = Object.create(null);
          for (const [hk, hv] of Object.entries(hook)) {
            if (hk !== 'enabled') {
              clonedHook[hk] = hv;
            }
          }
          return clonedHook;
        });
      } else {
        clonedDef[key] = value;
      }
    }
    return clonedDef;
  });
}

export function hashProjectHooksBlock(
  hooks: Record<string, unknown>,
  env: {
    readonly files: Record<string, Record<string, string> | null>;
    readonly settings: unknown;
  },
): string {
  const reviewedHooks: Record<string, unknown> = Object.create(null);
  for (const [event, definition] of Object.entries(hooks)) {
    if (event === 'disabled') continue;
    reviewedHooks[event] = HOOK_EVENTS.has(event)
      ? stripPerHookEnabledFlag(definition)
      : definition;
  }
  const execForm = hasExecFormHook(hooks);
  const stable = JSON.stringify(
    {
      hooks: reviewedHooks,
      env,
      ...(execForm && { execForm: true }),
    },
    (_key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = Object.create(null);
        for (const k of Object.keys(obj).sort()) {
          sorted[k] = obj[k];
        }
        return sorted;
      }
      return value;
    },
  );
  return createHash('sha256').update(stable).digest('hex');
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readWorkspaceEnvFilesSync(
  projectRoot: string,
): Record<string, Record<string, string> | null> {
  let realRoot = path.resolve(projectRoot);
  try {
    realRoot = realpathSync(realRoot);
  } catch {
    // Keep resolved path when realpath is unavailable (e.g. non-existent mock root).
  }
  const homeDir = os.homedir();
  const userLevelPaths = new Set([
    path.normalize(path.join(homeDir, '.qwen', '.env')),
    path.normalize(path.join(homeDir, '.env')),
  ]);
  const candidates = [
    path.join(realRoot, '.qwen', '.env'),
    path.join(realRoot, '.env'),
  ];
  const files: Record<string, Record<string, string> | null> = {};
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (userLevelPaths.has(path.normalize(candidate))) break;
    let realCandidate: string;
    try {
      realCandidate = realpathSync(candidate);
    } catch {
      break;
    }
    if (!isWithinRoot(realCandidate, realRoot)) break;
    try {
      files[candidate] = dotenv.parse(readFileSync(candidate, 'utf8'));
    } catch {
      files[candidate] = null;
    }
    break;
  }
  return files;
}

function hasAnyRunnableHook(hooks: Record<string, unknown>): boolean {
  for (const [event, definitions] of Object.entries(hooks)) {
    if (
      HOOKS_CONFIG_FIELDS.includes(event) ||
      !HOOK_EVENTS.has(event) ||
      !Array.isArray(definitions)
    ) {
      continue;
    }
    for (const definition of definitions) {
      if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
        continue;
      }
      if (definition['hooks'].some((hook) => isRecord(hook))) {
        return true;
      }
    }
  }
  return false;
}

function readProjectHooksSubjectSync(
  projectRoot: string,
  config?: Config,
): ProjectHooksSubject | undefined {
  const settingsPath = path.join(projectRoot, '.qwen', 'settings.json');
  let rawSettings: Record<string, unknown> | undefined;
  try {
    const raw = readFileSync(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(stripJsonComments(raw));
    if (isRecord(parsed)) {
      rawSettings = parsed;
    }
  } catch {
    rawSettings = undefined;
  }

  if (rawSettings && isRecord(rawSettings['hooks'])) {
    const hooks = rawSettings['hooks'];
    if (hasAnyRunnableHook(hooks)) {
      const env = {
        files: readWorkspaceEnvFilesSync(projectRoot),
        settings: rawSettings['env'] ?? null,
      };
      return {
        root: projectRoot,
        hooks,
        env,
        hash: hashProjectHooksBlock(hooks, env),
        fromRawWorkspaceFile: true,
      };
    }
  }

  const inMemoryProjectHooks = config?.getProjectHooks?.();
  if (
    isRecord(inMemoryProjectHooks) &&
    hasAnyRunnableHook(inMemoryProjectHooks)
  ) {
    const env = {
      files: readWorkspaceEnvFilesSync(projectRoot),
      settings: null,
    };
    return {
      root: projectRoot,
      hooks: inMemoryProjectHooks,
      env,
      hash: hashProjectHooksBlock(inMemoryProjectHooks, env),
      fromRawWorkspaceFile: false,
    };
  }

  return undefined;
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
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
  return extractValidHookApprovals(parseRawHookApprovalsObject(raw));
}

function readHookApprovalsSync(
  filePath = getHookApprovalsPath(),
): Record<string, HookApprovalRecord> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
  return extractValidHookApprovals(parseRawHookApprovalsObject(raw));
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

function serializeDiskRecord(record: HookApprovalRecord | undefined): string {
  return record ? `${record.status}:${record.hash}` : '';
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

function resolveEnvPlaceholders(
  value: unknown,
  env: NodeJS.ProcessEnv,
): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => {
      const replacement = env[name as string];
      return replacement !== undefined ? replacement : match;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveEnvPlaceholders(item, env));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveEnvPlaceholders(v, env);
    }
    return out;
  }
  return value;
}

function registerApprovedProjectHooks(
  config: Config,
  subject: ProjectHooksSubject,
): void {
  if (config.isTrustedFolder?.() === true) return;
  if (
    typeof config.isSettingSourceAllowed === 'function' &&
    !config.isSettingSourceAllowed(ConfigSource.Project)
  ) {
    return;
  }
  const registry = config.getHookSystem?.()?.getRegistry?.();
  if (!registry || typeof registry.registerHook !== 'function') return;

  const existingProjectHooks = registry
    .getAllHooks?.()
    .some((entry) => entry.source === ConfigSource.Project);
  if (existingProjectHooks) return;

  const disabledKeys = new Set<string>(
    Array.isArray(subject.hooks['disabled'])
      ? subject.hooks['disabled'].filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : [],
  );

  for (const [eventName, definitions] of Object.entries(subject.hooks)) {
    if (
      HOOKS_CONFIG_FIELDS.includes(eventName) ||
      !isHookEventName(eventName) ||
      !Array.isArray(definitions)
    ) {
      continue;
    }
    for (const definition of definitions) {
      if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
        continue;
      }
      const matcher =
        typeof definition['matcher'] === 'string'
          ? definition['matcher']
          : undefined;
      const sequential =
        typeof definition['sequential'] === 'boolean'
          ? definition['sequential']
          : undefined;
      for (const rawHook of definition['hooks']) {
        if (!isRecord(rawHook)) continue;
        if (rawHook['enabled'] === false) continue;
        const resolvedHook = resolveEnvPlaceholders(
          structuredClone(rawHook),
          process.env,
        ) as Record<string, unknown>;
        const command =
          typeof resolvedHook['command'] === 'string'
            ? resolvedHook['command']
            : undefined;
        if (command && disabledKeys.has(command)) continue;
        resolvedHook['source'] = ConfigSource.Project;
        try {
          registry.registerHook(
            resolvedHook as unknown as HookConfig,
            eventName,
            {
              matcher,
              sequential,
              source: ConfigSource.Project,
            },
          );
        } catch {
          // Skip invalid hook entries, matching HookRegistry.processHookDefinition.
        }
      }
    }
  }
}

function decideRuntimeStateForSubject(params: {
  readonly config: Config;
  readonly rootKey: string;
  readonly subject: ProjectHooksSubject | undefined;
  readonly approvals: Record<string, HookApprovalRecord> | undefined;
  readonly decisionOverrides?: Map<string, HookDecisionOverride>;
}): ProjectHooksRuntimeState {
  const { config, rootKey, subject, approvals, decisionOverrides } = params;
  // Fail closed when hookApprovals.json could not be read or parsed.
  if (approvals === undefined) {
    return 'suppressed';
  }

  const diskRecord = approvals[rootKey];
  const diskSnapshot = serializeDiskRecord(diskRecord);
  const currentHash = subject?.hash;

  const override = decisionOverrides?.get(rootKey);
  if (override !== undefined) {
    const diskChanged = override.diskSnapshot !== diskSnapshot;
    const blockChanged =
      override.blockHash !== undefined &&
      currentHash !== undefined &&
      override.blockHash !== currentHash;
    if (diskChanged || blockChanged) {
      decisionOverrides?.delete(rootKey);
    } else {
      return override.decision === 'approve' ? 'approved' : 'suppressed';
    }
  }

  if (diskRecord !== undefined) {
    if (currentHash === undefined) {
      // No disk/in-memory hooks subject to hash (e.g. minimal mock config):
      // respect explicit rejections and suppress pending/unverified blocks.
      return diskRecord.status === 'approved' ? 'approved' : 'suppressed';
    }
    if (diskRecord.hash === currentHash) {
      return diskRecord.status === 'approved' ? 'approved' : 'suppressed';
    }
    // Hash mismatch: hooks changed since the last review → pending (fail closed).
    return 'suppressed';
  }

  // No approval record on disk: trust only folders the runtime trusts.
  return config.isTrustedFolder?.() === true ? 'default' : 'suppressed';
}

export function evaluateProjectHooksRuntimeStateSync(
  config: Config,
  filePath = getHookApprovalsPath(),
): ProjectHooksRuntimeState {
  const sessionRoot = resolveSessionWorkspaceRoot(config);
  if (!sessionRoot) {
    return config.isTrustedFolder?.() === true ? 'default' : 'suppressed';
  }
  const rootKey = normalizeProjectRoot(sessionRoot);
  let approvals: Record<string, HookApprovalRecord> | undefined;
  try {
    approvals = readHookApprovalsSync(filePath);
  } catch {
    approvals = undefined;
  }
  const subject = readProjectHooksSubjectSync(sessionRoot, config);
  const state = decideRuntimeStateForSubject({
    config,
    rootKey,
    subject,
    approvals,
  });
  setProjectHooksRuntimeState(config, state);
  return state;
}

async function applyProjectHooksStateToConfig(
  config: Config,
  state: ProjectHooksRuntimeState,
  subject: ProjectHooksSubject | undefined,
  options: { readonly reloadFromSettings: boolean },
): Promise<void> {
  if (options.reloadFromSettings) {
    await config.reloadHooks?.('manual');
    syncAllHooksDisabled(config);
  }
  setProjectHooksRuntimeState(config, state);
  if (state === 'suppressed') {
    config.updateHookDefinitions?.({ projectHooks: {} });
    await config.getHookSystem?.()?.initialize({ emitToFeed: false });
    return;
  }
  if (state === 'approved' && subject) {
    registerApprovedProjectHooks(config, subject);
  }
}

export async function syncSessionProjectHooks(
  config: Config,
  options: {
    readonly approvalsPath?: string;
    readonly decisionOverrides?: Map<string, HookDecisionOverride>;
  } = {},
): Promise<void> {
  const sessionRoot = resolveSessionWorkspaceRoot(config);
  if (!sessionRoot) return;
  const rootKey = normalizeProjectRoot(sessionRoot);
  let approvals: Record<string, HookApprovalRecord> | undefined;
  try {
    approvals = readHookApprovalsSync(options.approvalsPath);
  } catch {
    approvals = undefined;
  }
  const subject = readProjectHooksSubjectSync(sessionRoot, config);
  const state = decideRuntimeStateForSubject({
    config,
    rootKey,
    subject,
    approvals,
    decisionOverrides: options.decisionOverrides,
  });
  await applyProjectHooksStateToConfig(config, state, subject, {
    reloadFromSettings: false,
  });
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
  decisionOverrides?: Map<string, HookDecisionOverride>,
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
  const approvalsPath = host.getApprovalsPath?.();

  if (typeof decisionHash === 'string') {
    await persistHookApproval(targetRoot, status, decisionHash, approvalsPath);
  }

  const affectedRoots = new Set<string>([targetRoot]);
  for (const config of configs) {
    const sessionRoot = resolveSessionWorkspaceRoot(config);
    if (sessionRoot) affectedRoots.add(normalizeProjectRoot(sessionRoot));
  }

  if (typeof decisionHash === 'string') {
    // Persisted decision is now authoritative on disk; drop any stale
    // in-memory hash-less override so external disk edits always win on reload.
    for (const root of affectedRoots) {
      decisionOverrides?.delete(root);
    }
  } else if (decisionOverrides) {
    let diskApprovals: Record<string, HookApprovalRecord> = {};
    try {
      diskApprovals = await readHookApprovals(approvalsPath);
    } catch {
      diskApprovals = {};
    }
    const targetSubject = readProjectHooksSubjectSync(targetRoot, configs[0]);
    for (const root of affectedRoots) {
      const subject =
        root === targetRoot ? targetSubject : readProjectHooksSubjectSync(root);
      decisionOverrides.set(root, {
        decision,
        blockHash: subject?.hash,
        diskSnapshot: serializeDiskRecord(diskApprovals[root]),
      });
    }
  }

  const targetState: ProjectHooksRuntimeState =
    decision === 'approve' ? 'approved' : 'suppressed';
  const results = await Promise.allSettled(
    configs.map((config) => {
      const sessionRoot = resolveSessionWorkspaceRoot(config) ?? targetRoot;
      const subject = readProjectHooksSubjectSync(sessionRoot, config);
      // A hash-bound decision applies only when the session's block matches
      // that hash (or has no disk/in-memory subject to compare against).
      const effectiveState: ProjectHooksRuntimeState =
        typeof decisionHash === 'string' &&
        subject !== undefined &&
        subject.hash !== decisionHash
          ? 'suppressed'
          : targetState;
      return applyProjectHooksStateToConfig(config, effectiveState, subject, {
        reloadFromSettings: true,
      });
    }),
  );
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failed) {
    throw failed.reason instanceof Error
      ? failed.reason
      : new Error(String(failed.reason));
  }
  return { decision, reloaded: true };
}

export async function handleWorkspaceHooksReload(
  params: Record<string, unknown>,
  host: WorkspaceHooksControlHost,
  decisionOverrides?: Map<string, HookDecisionOverride>,
): Promise<{ reloaded: boolean }> {
  const cwd = readOptionalCwd(params);
  const { targetRoot, configs } = collectMatchingConfigs(cwd, host);
  if (configs.length === 0) {
    return { reloaded: true };
  }

  let approvals: Record<string, HookApprovalRecord> | undefined;
  let approvalsReadFailed = false;
  try {
    approvals = await readHookApprovals(host.getApprovalsPath?.());
  } catch {
    approvals = undefined;
    approvalsReadFailed = true;
  }

  const results = await Promise.allSettled(
    configs.map((config) => {
      const sessionRoot = resolveSessionWorkspaceRoot(config);
      const rootKey = sessionRoot
        ? normalizeProjectRoot(sessionRoot)
        : targetRoot;
      const subject = readProjectHooksSubjectSync(
        sessionRoot ?? targetRoot,
        config,
      );
      const state = decideRuntimeStateForSubject({
        config,
        rootKey,
        subject,
        approvals,
        decisionOverrides,
      });
      return applyProjectHooksStateToConfig(config, state, subject, {
        reloadFromSettings: true,
      });
    }),
  );
  return {
    reloaded:
      !approvalsReadFailed &&
      results.every((result) => result.status === 'fulfilled'),
  };
}
