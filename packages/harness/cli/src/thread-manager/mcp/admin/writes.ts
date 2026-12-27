/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Writes to user and project `mcpServers`: validate, create (batch), update,
 * delete and enable/disable.
 *
 * Every write runs inside the settings file lock and first compares the
 * caller's `expectedVersion` with the `mcpServers` on disk; on a mismatch
 * nothing is written (`VERSION_CONFLICT`). A batch is written all or nothing.
 * Replacing an existing entry needs the `confirmToken` from validation, bound
 * to the version and the exact items.
 *
 * User writes wait for a bounded pool sync. Project writes schedule connection
 * and session updates in the background after the file is saved.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  clearProjectMcpJsonCache,
  getProjectMcpWriteOptions,
  isRecord,
  type MCPServerConfig,
} from '@qwen-code/core';
import {
  deleteCommentJsonProperty,
  setCommentJsonProperty,
  type LoadedSettings,
  type SettingsMutationEditor,
} from '@qwen-code/resource';
import { configIssues } from '../../../config/mcpServerValidation.js';
import { mutateSettingsFile } from '../../../config/settingsPersistence.js';
import type { DaemonMcpContext } from './context.js';
import type {
  DaemonMcpEditItem,
  DaemonMcpEditResultItem,
} from './daemonMcpService.js';
import { DaemonMcpError } from './errors.js';
import type { ProjectPoolSync } from './projectPoolSync.js';
import { describeUserMcpServer, type McpServerSummary } from './queries.js';
import {
  parseServerId,
  projectMcpServerId,
  type ProjectMcpSource,
  userMcpServerId,
} from './serverIds.js';
import {
  canonicalJson,
  mcpConfigVersion,
  rawUserMcpServers,
  requireReadable,
} from './userSettings.js';

export const MAX_MCP_WRITE_ITEMS = 100;
const MAX_CONFIG_KEY_LENGTH = 200;
const CONFIRM_TOKEN_TTL_MS = 5 * 60 * 1000;
/** Per process: tokens do not survive a daemon restart. */
const CONFIRM_TOKEN_SECRET = randomBytes(32);

/** A user-level entry: by `serverId`, or by `configKey` for one that does not load. */
export type UserServerTarget =
  | { readonly serverId: string; readonly configKey?: never }
  | { readonly configKey: string; readonly serverId?: never };

export interface McpValidateItem {
  readonly configKey: string;
  readonly config: unknown;
  readonly intent: 'create' | 'update';
}

export interface McpValidateResult {
  readonly valid: boolean;
  readonly configVersion: string;
  readonly items: ReadonlyArray<{
    readonly configKey: string;
    readonly ok: boolean;
    readonly issues: readonly string[];
    readonly warnings?: readonly string[];
    readonly preview?: 'create' | 'replace' | 'update';
  }>;
  /** Present when the batch is valid and would replace an existing entry. */
  readonly confirmToken?: string;
}

export interface McpCreateItem {
  readonly configKey: string;
  readonly config: unknown;
  readonly onConflict?: 'reject' | 'replace';
}

export interface McpCreateResult {
  readonly configVersion: string;
  readonly items: ReadonlyArray<{
    readonly configKey: string;
    readonly serverId: string;
    readonly action: 'created' | 'replaced';
  }>;
}

export interface McpUpdateResult {
  readonly configVersion: string;
  readonly serverId: string;
}

export interface McpDeleteResult {
  readonly configVersion: string;
  /** The config key removed. */
  readonly deleted: string;
  /** Resolved before the write, so OAuth cleanup targets the deleted endpoint. */
  readonly config?: MCPServerConfig;
}

export interface McpSetEnabledResult {
  readonly configVersion: string;
  readonly server: McpServerSummary;
}

/** Clock for confirm-token expiry; tests pin it. */
export type Clock = () => number;

export function validateUserMcpServers(
  context: DaemonMcpContext,
  items: readonly McpValidateItem[],
  now: Clock = Date.now,
): McpValidateResult {
  requireItemCount(items.length);
  const current = rawUserMcpServers(
    requireReadable(context.readUserSettings()),
  );
  return validateMcpServers(current, items, now);
}

function validateMcpServers(
  current: Record<string, unknown>,
  items: readonly McpValidateItem[],
  now: Clock,
  project?: ProjectSettings,
  warningsFor?: (configKey: string) => readonly string[] | undefined,
): McpValidateResult {
  const configVersion = project?.configVersion ?? mcpConfigVersion(current);
  const seen = new Set<string>();
  const results = items.map((item) => {
    const issues = itemIssues(item, seen, project?.configIssues);
    const exists = Object.hasOwn(current, item.configKey);
    if (item.intent === 'update' && !exists) {
      issues.push(`MCP server "${item.configKey}" does not exist.`);
    }
    const preview: 'create' | 'replace' | 'update' =
      item.intent === 'update' ? 'update' : exists ? 'replace' : 'create';
    const warnings = warningsFor?.(item.configKey);
    return {
      configKey: item.configKey,
      ok: issues.length === 0,
      issues,
      ...(warnings?.length ? { warnings } : {}),
      ...(issues.length === 0 ? { preview } : {}),
    } as const;
  });
  const valid = results.every((result) => result.ok);
  const replaces = results.some((result) => result.preview === 'replace');
  return {
    valid,
    configVersion,
    items: results,
    ...(valid && replaces
      ? {
          confirmToken: issueConfirmToken(
            confirmationVersion(configVersion, project?.directory),
            items.filter((item) => item.intent === 'create'),
            now(),
          ),
        }
      : {}),
  };
}

export async function createUserMcpServers(
  context: DaemonMcpContext,
  request: {
    readonly expectedVersion: string;
    readonly items: readonly McpCreateItem[];
    readonly confirmToken?: string;
  },
  now: Clock = Date.now,
): Promise<McpCreateResult> {
  requireItemCount(request.items.length);
  const seen = new Set<string>();
  const invalid = request.items
    .map((item) => ({
      config_key: item.configKey,
      issues: itemIssues(item, seen),
    }))
    .filter((item) => item.issues.length > 0);
  if (invalid.length > 0) {
    throw new DaemonMcpError(
      'INVALID_CONFIG',
      'Some MCP server configurations are invalid; nothing was written.',
      { items: invalid },
    );
  }
  if (request.items.some((item) => item.onConflict === 'replace')) {
    verifyConfirmToken(
      request.confirmToken,
      request.expectedVersion,
      request.items,
      now(),
    );
  }

  const items: Array<McpCreateResult['items'][number]> = [];
  const configVersion = await writeUserMcpServers(
    context,
    request.expectedVersion,
    (current, editor) => {
      const conflicts = request.items.filter(
        (item) =>
          Object.hasOwn(current, item.configKey) &&
          item.onConflict !== 'replace',
      );
      if (conflicts.length > 0) {
        return new DaemonMcpError(
          'ALREADY_EXISTS',
          'Some MCP servers already exist; nothing was written.',
          { config_keys: conflicts.map((item) => item.configKey) },
        );
      }
      for (const item of request.items) {
        items.push({
          configKey: item.configKey,
          serverId: userMcpServerId(item.configKey),
          action: Object.hasOwn(current, item.configKey)
            ? 'replaced'
            : 'created',
        });
        editor.set(['mcpServers', item.configKey], item.config);
      }
      return undefined;
    },
  );
  return { configVersion, items };
}

/**
 * `replace` swaps the editable fields and keeps `disabled`; `merge` is a
 * shallow top-level merge (a given `env` replaces the old one). An entry that
 * is not an object can only be replaced.
 */
export async function updateUserMcpServer(
  context: DaemonMcpContext,
  request: UserServerTarget & {
    readonly expectedVersion: string;
    readonly mode: 'replace' | 'merge';
    readonly config: unknown;
  },
): Promise<McpUpdateResult> {
  const configKey = configKeyOf(request);
  const patch = request.config;
  if (!isRecord(patch)) {
    throw invalidConfig(configKey, ['config must be an object.']);
  }
  const configVersion = await writeUserMcpServers(
    context,
    request.expectedVersion,
    (current, editor) => {
      if (!Object.hasOwn(current, configKey)) return notFound(configKey);
      const existing = current[configKey];
      let next: Record<string, unknown>;
      if (request.mode === 'replace') {
        const disabled = isRecord(existing) && existing['disabled'] === true;
        next = { ...patch, ...(disabled ? { disabled: true } : {}) };
      } else if (isRecord(existing)) {
        next = { ...existing, ...patch };
      } else {
        return invalidConfig(configKey, [
          'The entry is not an object; use mode "replace".',
        ]);
      }
      const issues = configIssues(configKey, next);
      if (issues.length > 0) return invalidConfig(configKey, issues);
      editor.set(['mcpServers', configKey], next);
      return undefined;
    },
  );
  return { configVersion, serverId: userMcpServerId(configKey) };
}

/** Removes the entry from settings only; credentials are the caller's. */
export async function deleteUserMcpServer(
  context: DaemonMcpContext,
  request: UserServerTarget & { readonly expectedVersion: string },
): Promise<McpDeleteResult> {
  const configKey = configKeyOf(request);
  const settings = requireReadable(context.readUserSettings());
  const config = settings.user.settings.mcpServers?.[configKey];
  const configVersion = writeMcpServers(
    settings,
    'user',
    request.expectedVersion,
    (current, editor) => {
      if (!Object.hasOwn(current, configKey)) return notFound(configKey);
      editor.delete(['mcpServers', configKey]);
      return undefined;
    },
  );
  await context.syncPool();
  return { configVersion, deleted: configKey, config };
}

/** Writes only `disabled`; config and credentials are kept. */
export async function setUserMcpServerEnabled(
  context: DaemonMcpContext,
  request: {
    readonly serverId: string;
    readonly enabled: boolean;
    readonly expectedVersion?: string;
  },
): Promise<McpSetEnabledResult> {
  const configKey = configKeyOf(request);
  const configVersion = await writeUserMcpServers(
    context,
    request.expectedVersion,
    (current, editor) => {
      if (!isRecord(current[configKey])) return notFound(configKey);
      if (request.enabled) {
        editor.delete(['mcpServers', configKey, 'disabled']);
      } else {
        editor.set(['mcpServers', configKey, 'disabled'], true);
      }
      return undefined;
    },
  );
  return {
    configVersion,
    server: await describeUserMcpServer(context, configKey),
  };
}

type ProjectSettings = ReturnType<ProjectPoolSync['readForEdit']>;
type ProjectEditResult =
  | Extract<DaemonMcpEditResultItem, { op: 'create' | 'update' }>
  | { op: 'set_enabled'; serverId: string }
  | {
      op: 'delete';
      deleted: string;
      serverId: string;
      config?: MCPServerConfig;
    };

export function validateProjectMcpServers(
  view: ProjectSettings,
  items: readonly DaemonMcpEditItem[],
): McpValidateResult {
  const { source, current, targets } = projectBatch(view, items);
  const validation = targets.map(({ item, key: configKey }) => {
    if (item.op === 'create') return { ...item, intent: 'create' as const };
    if (item.op !== 'update') {
      throw new DaemonMcpError(
        'INVALID_CONFIG',
        `"validate" accepts only create and update items; got "${item.op}".`,
      );
    }
    return {
      configKey,
      intent: 'update' as const,
      config: Object.hasOwn(current, configKey)
        ? projectUpdateConfig(current[configKey], item, configKey)
        : item.config,
    };
  });
  return validateMcpServers(current, validation, Date.now, view, (key) => {
    const winner = view.entries.find(
      (entry) =>
        entry.source !== source &&
        !entry.shadowedBy &&
        entry.registration.key.name === key,
    );
    return winner
      ? [`MCP server "${key}" is shadowed by ${winner.configPath}.`]
      : undefined;
  });
}

export function applyProjectMcpServers(
  view: ProjectSettings,
  request: {
    readonly expectedVersion?: string;
    readonly confirmToken?: string;
    readonly items: readonly DaemonMcpEditItem[];
  },
): { configVersion: string; results: ProjectEditResult[]; keys: string[] } {
  const version = request.expectedVersion ?? view.configVersion;
  if (
    request.expectedVersion === undefined &&
    request.items.some((item) => item.op !== 'set_enabled')
  ) {
    throw new DaemonMcpError(
      'INVALID_CONFIG',
      'expected_version is required for create/update/delete batches.',
    );
  }
  if (version !== view.configVersion) throw versionConflict();
  const { source, current, targets } = projectBatch(view, request.items);
  const creates = request.items.filter((item) => item.op === 'create');
  if (
    creates.some(
      (item) =>
        item.onConflict === 'replace' && Object.hasOwn(current, item.configKey),
    )
  ) {
    verifyConfirmToken(
      request.confirmToken,
      confirmationVersion(version, view.directory),
      creates,
      Date.now(),
    );
  }

  const seen = new Set<string>();
  const plan = targets.map(
    ({
      item,
      key,
    }): {
      key: string;
      result: ProjectEditResult;
      config?: Record<string, unknown>;
      enabled?: boolean;
    } => {
      const keyIssues = configKeyIssues(key, seen);
      if (keyIssues.length) throw invalidConfig(key, keyIssues);
      const serverId = projectMcpServerId(source, view.directory, key);
      const exists = Object.hasOwn(current, key);
      const old = current[key];
      if (item.op === 'create') {
        if (exists && item.onConflict !== 'replace') {
          throw new DaemonMcpError(
            'ALREADY_EXISTS',
            `MCP server "${key}" already exists.`,
          );
        }
        return {
          key,
          config: requireProjectConfig(view, key, item.config),
          result: {
            op: 'create',
            configKey: key,
            serverId,
            action: exists ? 'replaced' : 'created',
          },
        };
      }
      if (!exists)
        throw new DaemonMcpError(
          'NOT_FOUND',
          `Unknown project MCP server "${key}".`,
        );
      if (item.op === 'delete') {
        const entry = view.entries.find(
          (entry) =>
            entry.source === source && entry.registration.key.name === key,
        );
        return {
          key,
          result: {
            op: 'delete',
            deleted: key,
            serverId,
            config: entry?.registration.config,
          },
        };
      }
      if (item.op === 'set_enabled') {
        requireProjectConfig(view, key, old);
        return {
          key,
          enabled: item.enabled,
          result: { op: 'set_enabled', serverId },
        };
      }
      return {
        key,
        config: requireProjectConfig(view, key, projectUpdateConfig(old, item, key)),
        result: { op: 'update', serverId },
      };
    },
  );
  const path = view.paths[source];
  let configVersion: string;
  try {
    const writeOptions = getProjectMcpWriteOptions(
      view.directory,
      path,
      view.settings.user.path,
    );
    const written = mutateSettingsFile(path, (latest) => {
      const fresh = view.reread();
      if (!fresh.writable[source] || fresh.paths[source] !== path) {
        throw new DaemonMcpError(
          'INVALID_DIRECTORY',
          'Unsafe project MCP target.',
        );
      }
      const raw = latest['mcpServers'];
      if (
        mcpConfigVersion({
          ...fresh.raw,
          [source]: isRecord(raw) ? raw : {},
        }) !== version
      ) {
        throw versionConflict();
      }
      let changed = false;
      for (const { key, config, enabled } of plan) {
        const field = ['mcpServers', key];
        if (enabled !== undefined) field.push('disabled');
        const value = enabled === false ? true : config;
        const edited =
          value === undefined
            ? deleteCommentJsonProperty(latest, field)
            : setCommentJsonProperty(latest, field, value);
        changed ||= edited;
      }
      return changed;
    }, writeOptions);
    if (source === 'project-file') clearProjectMcpJsonCache(view.directory);
    configVersion = mcpConfigVersion({
      ...view.raw,
      [source]: written.originalSettings['mcpServers'] ?? {},
    });
  } catch (error) {
    if (error instanceof DaemonMcpError) throw error;
    throw new DaemonMcpError(
      'WRITE_FAILED',
      'MCP settings could not be saved.',
    );
  }
  return {
    configVersion,
    results: plan.map(({ result }) => result),
    keys: plan.map(({ key }) => key),
  };
}

/** The file lock and atomic rename cover exactly one file per batch. */
function projectBatch(
  view: ProjectSettings,
  items: readonly DaemonMcpEditItem[],
) {
  requireItemCount(items.length);
  const targets = items.map((item) => ({
    item,
    ...projectTarget(view, item),
  }));
  const source = targets[0]!.source;
  if (targets.some((target) => target.source !== source)) {
    throw new DaemonMcpError(
      'INVALID_CONFIG',
      'A project MCP edit batch must target a single file.',
    );
  }
  if (!view.writable[source]) {
    throw new DaemonMcpError('INVALID_DIRECTORY', 'Unsafe project MCP target.');
  }
  return { source, current: view.raw[source], targets };
}

function projectTarget(
  view: ProjectSettings,
  item: DaemonMcpEditItem,
): { source: ProjectMcpSource; key: string } {
  // Creates and legacy key-only edits always address the default settings file.
  if (item.op === 'create') return { source: 'project', key: item.configKey };
  const configKey = 'configKey' in item ? item.configKey : undefined;
  if ((item.serverId === undefined) === (configKey === undefined)) {
    throw new DaemonMcpError(
      'INVALID_CONFIG',
      'exactly one of server_id or config_key is required',
    );
  }
  if (configKey !== undefined) {
    if (
      !Object.hasOwn(view.raw.project, configKey) &&
      view.entries.some((entry) => entry.registration.key.name === configKey)
    ) {
      throw new DaemonMcpError(
        'NOT_WRITABLE',
        'Use server_id to edit a project MCP server outside the default settings file.',
      );
    }
    return { source: 'project', key: configKey };
  }
  if (view.isPlugin(item.serverId!)) {
    throw new DaemonMcpError('NOT_WRITABLE', 'Plugin MCP servers are read-only.');
  }
  const entry = view.entries.find(
    (entry) =>
      projectMcpServerId(
        entry.source,
        view.directory,
        entry.registration.key.name,
      ) === item.serverId,
  );
  if (!entry)
    throw new DaemonMcpError('NOT_FOUND', 'Project MCP server not found.');
  return { source: entry.source, key: entry.registration.key.name };
}

function projectUpdateConfig(
  existing: unknown,
  item: Extract<DaemonMcpEditItem, { op: 'update' }>,
  configKey: string,
): unknown {
  if (!isRecord(item.config)) return item.config;
  if (item.mode === 'replace') {
    return {
      ...item.config,
      ...(isRecord(existing) && existing['disabled'] === true
        ? { disabled: true }
        : {}),
    };
  }
  if (!isRecord(existing)) {
    throw invalidConfig(configKey, [
      'The entry is not an object; use mode "replace".',
    ]);
  }
  return { ...existing, ...item.config };
}

function requireProjectConfig(
  view: ProjectSettings,
  key: string,
  config: unknown,
): Record<string, unknown> {
  const issues = view.configIssues(key, config);
  if (issues.length || !isRecord(config)) throw invalidConfig(key, issues);
  return config;
}

// ── internals ──────────────────────────────────────────────────────────────

/**
 * Runs `apply` inside the settings lock against the `mcpServers` on disk.
 * `apply` must not edit when it returns an error, so a rejected write leaves
 * the file untouched. Then syncs the pool. Returns the new version.
 */
async function writeUserMcpServers(
  context: DaemonMcpContext,
  expectedVersion: string | undefined,
  apply: (
    current: Record<string, unknown>,
    editor: SettingsMutationEditor,
  ) => DaemonMcpError | undefined,
): Promise<string> {
  const settings = requireReadable(context.readUserSettings());
  const version = writeMcpServers(settings, 'user', expectedVersion, apply);
  await context.syncPool();
  return version;
}

function writeMcpServers(
  settings: LoadedSettings,
  scope: 'user' | 'project',
  expectedVersion: string | undefined,
  apply: (
    current: Record<string, unknown>,
    editor: SettingsMutationEditor,
  ) => DaemonMcpError | undefined,
): string {
  let failure: DaemonMcpError | undefined;
  const written = settings.mutateScope(scope, (editor) => {
    const raw = editor.get(['mcpServers']);
    const current = isRecord(raw) ? raw : {};
    if (
      expectedVersion !== undefined &&
      mcpConfigVersion(current) !== expectedVersion
    ) {
      failure = versionConflict();
      return;
    }
    failure = apply(current, editor);
  });
  if (failure) throw failure;
  if (!written) {
    throw new DaemonMcpError(
      'WRITE_FAILED',
      'MCP settings could not be saved.',
    );
  }
  const raw = settings[scope].originalSettings.mcpServers;
  return mcpConfigVersion(isRecord(raw) ? raw : {});
}

function versionConflict(): DaemonMcpError {
  return new DaemonMcpError(
    'VERSION_CONFLICT',
    'MCP settings changed since they were read; reload and try again.',
  );
}

/** The config key a write targets; plugin servers are read-only. */
function configKeyOf(target: UserServerTarget): string {
  if (target.configKey !== undefined) return target.configKey;
  const parsed = parseServerId(target.serverId);
  if (parsed?.kind === 'plugin' || parsed?.kind === 'enterprise') {
    throw new DaemonMcpError(
      'NOT_WRITABLE',
      `MCP server "${target.serverId}" comes from a plugin; only user-level servers can be changed here.`,
    );
  }
  if (!parsed) {
    throw new DaemonMcpError(
      'NOT_FOUND',
      `Unknown MCP server "${target.serverId}".`,
    );
  }
  return parsed.configKey;
}

function itemIssues(
  item: { readonly configKey: string; readonly config: unknown },
  seen: Set<string>,
  validate = configIssues,
): string[] {
  return [
    ...configKeyIssues(item.configKey, seen),
    ...validate(item.configKey, item.config),
  ];
}

function configKeyIssues(configKey: string, seen: Set<string>): string[] {
  if (typeof configKey !== 'string' || configKey.length === 0) {
    return ['config_key must be a non-empty string.'];
  }
  const issues: string[] = [];
  if (configKey.trim() !== configKey) {
    issues.push('config_key must not start or end with whitespace.');
  }
  if (configKey.length > MAX_CONFIG_KEY_LENGTH) {
    issues.push(
      `config_key must be at most ${MAX_CONFIG_KEY_LENGTH} characters.`,
    );
  }
  if (seen.has(configKey)) {
    issues.push(`config_key "${configKey}" appears more than once.`);
  }
  seen.add(configKey);
  return issues;
}

function requireItemCount(count: number): void {
  if (count < 1 || count > MAX_MCP_WRITE_ITEMS) {
    throw new DaemonMcpError(
      'INVALID_CONFIG',
      `items must contain 1 to ${MAX_MCP_WRITE_ITEMS} entries.`,
    );
  }
}

function notFound(configKey: string): DaemonMcpError {
  return new DaemonMcpError(
    'NOT_FOUND',
    `Unknown MCP server "${userMcpServerId(configKey)}".`,
  );
}

function invalidConfig(configKey: string, issues: string[]): DaemonMcpError {
  return new DaemonMcpError(
    'INVALID_CONFIG',
    'The MCP server configuration is invalid; nothing was written.',
    { items: [{ config_key: configKey, issues }] },
  );
}

// ── confirm token ──────────────────────────────────────────────────────────

type TokenItems = ReadonlyArray<{ configKey: string; config: unknown }>;

function confirmationVersion(
  version: string,
  projectDirectory?: string,
): string {
  return projectDirectory === undefined
    ? version
    : `${projectDirectory}\0${version}`;
}

function tokenSubject(version: string, items: TokenItems, expiresAt: number) {
  const canonicalItems = items
    .map((item) => ({ k: item.configKey, c: item.config }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  return `${version}\n${canonicalJson(canonicalItems)}\n${expiresAt}`;
}

function sign(payload: string): string {
  return createHmac('sha256', CONFIRM_TOKEN_SECRET)
    .update(payload)
    .digest('base64url');
}

function issueConfirmToken(
  version: string,
  items: TokenItems,
  now: number,
): string {
  const expiresAt = now + CONFIRM_TOKEN_TTL_MS;
  return `${expiresAt}.${sign(tokenSubject(version, items, expiresAt))}`;
}

function verifyConfirmToken(
  token: string | undefined,
  version: string,
  items: TokenItems,
  now: number,
): void {
  if (!token) {
    throw new DaemonMcpError(
      'CONFIRM_REQUIRED',
      'Replacing an existing MCP server needs the confirm_token from validate.',
    );
  }
  const [expiresAtText, signatureText] = token.split('.');
  const expiresAt = Number(expiresAtText);
  const signature = Buffer.from(signatureText ?? '');
  const expected = Buffer.from(sign(tokenSubject(version, items, expiresAt)));
  const matches =
    signature.length === expected.length &&
    timingSafeEqual(signature, expected);
  if (!matches || !Number.isFinite(expiresAt) || now > expiresAt) {
    throw new DaemonMcpError(
      'CONFIRM_EXPIRED',
      'The confirm_token is expired or does not match these items; validate again.',
    );
  }
}
