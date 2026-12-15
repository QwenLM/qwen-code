/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  isManagedMcpToolList,
  MANAGED_MCP_MAX_DESCRIPTION_BYTES,
  MANAGED_MCP_MAX_DISCOVERY_TIMEOUT_MS,
  MANAGED_MCP_MIN_DISCOVERY_TIMEOUT_MS,
} from '@qwen-code/qwen-code-core/extension/managed-mcp-recipe.js';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { redactMcpServersSetting } from '@qwen-code/serve/support/config/mcp-server-secrets.js';
import type {
  ManagedHookDefinition,
  ManagedHookManifest,
} from './managed-hook-runtime.js';
import type {
  ManagedMcpDefinition,
  ManagedMcpManifest,
} from './managed-mcp-runtime.js';

export const LOCAL_USER_HOOK_CATALOG_ID = 'local-user-hooks';

const IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const MAX_REQUEST_TIMEOUT_MS = 600_000;
const VALID_HOOK_EVENTS = new Set<string>(Object.values(HookEventName));

export type ManagedLocalAssetSyncStatus =
  | 'not_synced'
  | 'synced'
  | 'outdated'
  | 'conflict';

export interface ManagedLocalMcpAsset {
  name: string;
  serverId: string;
  transport: 'stdio' | 'streamable-http' | 'sse' | 'unknown';
  summary: string;
  envKeys: string[];
  headerKeys: string[];
  redactedConfig: Record<string, unknown>;
  digest: string;
  risk: 'executable';
  requiresConfirmation: true;
  compatible: boolean;
  error?: string;
  syncStatus: ManagedLocalAssetSyncStatus;
  syncedRevision?: number;
  syncedDigest?: string;
}

export interface ManagedLocalHookAsset {
  hookId: string;
  eventName: string;
  matcher?: string;
  hookType: string;
  name?: string;
  summary: string;
  envKeys: string[];
  headerKeys: string[];
  digest: string;
  risk: 'executable';
  requiresConfirmation: true;
  compatible: boolean;
  error?: string;
  syncStatus: ManagedLocalAssetSyncStatus;
  syncedCatalogRevision?: number;
  syncedDigest?: string;
}

export interface InternalMcpCandidate {
  asset: ManagedLocalMcpAsset;
  definitionInput?: Omit<
    ManagedMcpDefinition,
    'tenantId' | 'workspaceId' | 'serverRevision'
  >;
}

export interface InternalHookCandidate {
  asset: ManagedLocalHookAsset;
  hookDefinition?: ManagedHookDefinition;
}

export function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function toStringRecord(
  value: unknown,
): Record<string, string> | undefined | null {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string' || k.includes('\0') || v.includes('\0')) {
      return null;
    }
    out[k] = v;
  }
  return out;
}

function safeUrlHostSummary(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function sanitizeInspectionUrl(value: string): string {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol)
      ? `${parsed.protocol}//${parsed.host}${parsed.pathname}`
      : '[redacted-url]';
  } catch {
    return '[invalid-url]';
  }
}

function sanitizeMcpConfigForInspection(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  for (const key of ['url', 'httpUrl']) {
    const value = out[key];
    if (typeof value === 'string') out[key] = sanitizeInspectionUrl(value);
  }
  const oauth = out['oauth'];
  if (isPlainObject(oauth)) {
    const nextOauth: Record<string, unknown> = { ...oauth };
    for (const key of [
      'authorizationUrl',
      'tokenUrl',
      'registrationUrl',
      'redirectUri',
    ]) {
      const value = nextOauth[key];
      if (typeof value === 'string') {
        nextOauth[key] = sanitizeInspectionUrl(value);
      }
    }
    out['oauth'] = nextOauth;
  }
  return out;
}

export function discoverUserMcpServers(
  settings: Record<string, unknown>,
  tenantId: string,
  workspaceId: string,
  existingManifest: ManagedMcpManifest,
): InternalMcpCandidate[] {
  const rawMap = isPlainObject(settings['mcpServers'])
    ? settings['mcpServers']
    : {};
  const redactedAll = isPlainObject(redactMcpServersSetting(rawMap))
    ? (redactMcpServersSetting(rawMap) as Record<string, unknown>)
    : {};

  const candidates: InternalMcpCandidate[] = [];
  for (const name of Object.keys(rawMap).sort()) {
    const raw = rawMap[name];
    const redactedConfig = isPlainObject(redactedAll[name])
      ? sanitizeMcpConfigForInspection(
          redactedAll[name] as Record<string, unknown>,
        )
      : {};
    if (!isPlainObject(raw)) {
      candidates.push({
        asset: {
          name,
          serverId: name,
          transport: 'unknown',
          summary: 'Invalid MCP configuration entry',
          envKeys: [],
          headerKeys: [],
          redactedConfig,
          digest: sha256Json(['invalid-mcp', name]),
          risk: 'executable',
          requiresConfirmation: true,
          compatible: false,
          error: 'MCP server configuration must be a JSON object.',
          syncStatus: 'not_synced',
        },
      });
      continue;
    }

    const envRecord = toStringRecord(raw['env']);
    const headersRecord = toStringRecord(raw['headers']);
    const envKeys = envRecord ? Object.keys(envRecord).sort() : [];
    const headerKeys = headersRecord ? Object.keys(headersRecord).sort() : [];
    const serverId = name;
    const latestExisting = existingManifest.servers
      .filter(
        (entry) =>
          entry.tenantId === tenantId &&
          entry.workspaceId === workspaceId &&
          entry.serverId === serverId,
      )
      .sort((a, b) => b.serverRevision - a.serverRevision)[0];

    let error: string | undefined;
    let transport: 'stdio' | 'streamable-http' | 'sse' | 'unknown' = 'unknown';
    let summary = '';
    let definitionInput:
      | Omit<
          ManagedMcpDefinition,
          'tenantId' | 'workspaceId' | 'serverRevision'
        >
      | undefined;

    if (!IDENTIFIER_RE.test(serverId)) {
      error = 'Server name contains characters unsupported by Managed MCP IDs.';
    } else if (typeof raw['command'] === 'string' && raw['command'].trim()) {
      transport = 'stdio';
      const command = raw['command'];
      const args = raw['args'];
      if (command.includes('\0')) {
        error = 'Command contains NUL byte.';
      } else if (
        args !== undefined &&
        (!Array.isArray(args) ||
          !args.every(
            (item) => typeof item === 'string' && !item.includes('\0'),
          ))
      ) {
        error = 'args must be an array of strings without NUL bytes.';
      } else if (envRecord === null) {
        error = 'env must be a string map without NUL bytes.';
      } else {
        const argList = args as string[] | undefined;
        summary = argList?.length ? `${command} ${argList.join(' ')}` : command;
        const baseFields = {
          serverId,
          transport: 'stdio' as const,
          command,
          ...(argList ? { args: argList } : {}),
          ...(envRecord ? { env: envRecord } : {}),
        };
        definitionInput = {
          ...baseFields,
          definitionDigest: sha256Json(baseFields),
        };
      }
    } else if (
      typeof (raw['httpUrl'] ?? raw['url']) === 'string' &&
      String(raw['httpUrl'] ?? raw['url']).trim()
    ) {
      const rawUrl = String(raw['httpUrl'] ?? raw['url']).trim();
      transport = raw['type'] === 'sse' ? 'sse' : 'streamable-http';
      try {
        const parsedUrl = new URL(rawUrl);
        if (
          !['http:', 'https:'].includes(parsedUrl.protocol) ||
          parsedUrl.username ||
          parsedUrl.password
        ) {
          error =
            'MCP URL must use http/https without embedded username or password.';
        } else if (headersRecord === null) {
          error = 'headers must be a string map without NUL bytes.';
        } else {
          summary = safeUrlHostSummary(rawUrl);
          const baseFields = {
            serverId,
            transport,
            url: rawUrl,
            ...(headersRecord ? { headers: headersRecord } : {}),
          };
          definitionInput = {
            ...baseFields,
            definitionDigest: sha256Json(baseFields),
          };
        }
      } catch {
        error = 'Invalid MCP server URL.';
      }
    } else {
      error = 'MCP server must define either command (stdio) or url/httpUrl.';
    }

    if (definitionInput && !error) {
      const extras: {
        timeoutMs?: number;
        discoveryTimeoutMs?: number;
        description?: string;
        includeTools?: readonly string[];
      } = {};
      if (raw['timeout'] !== undefined) {
        const timeoutMs = Number(raw['timeout']);
        if (
          Number.isSafeInteger(timeoutMs) &&
          timeoutMs > 0 &&
          timeoutMs <= MAX_REQUEST_TIMEOUT_MS
        ) {
          extras.timeoutMs = timeoutMs;
        }
      }
      if (raw['discoveryTimeoutMs'] !== undefined) {
        const discoveryTimeoutMs = Number(raw['discoveryTimeoutMs']);
        if (
          Number.isSafeInteger(discoveryTimeoutMs) &&
          discoveryTimeoutMs >= MANAGED_MCP_MIN_DISCOVERY_TIMEOUT_MS &&
          discoveryTimeoutMs <= MANAGED_MCP_MAX_DISCOVERY_TIMEOUT_MS
        ) {
          extras.discoveryTimeoutMs = discoveryTimeoutMs;
        }
      }
      if (
        typeof raw['description'] === 'string' &&
        raw['description'].trim() &&
        !raw['description'].includes('\0') &&
        Buffer.byteLength(raw['description'], 'utf8') <=
          MANAGED_MCP_MAX_DESCRIPTION_BYTES
      ) {
        extras.description = raw['description'];
      }
      if (
        raw['includeTools'] !== undefined &&
        isManagedMcpToolList(raw['includeTools'])
      ) {
        extras.includeTools = raw['includeTools'];
      }
      const combined = { ...definitionInput, ...extras };
      const { definitionDigest: _ignored, ...canonical } = combined;
      definitionInput = {
        ...canonical,
        definitionDigest: sha256Json(canonical),
      };
    }

    const digest =
      definitionInput?.definitionDigest ??
      sha256Json(['incompatible', name, error]);
    let syncStatus: ManagedLocalAssetSyncStatus = 'not_synced';
    if (latestExisting) {
      syncStatus =
        latestExisting.definitionDigest === digest ? 'synced' : 'outdated';
    }

    candidates.push({
      asset: {
        name,
        serverId,
        transport,
        summary: summary || error || name,
        envKeys,
        headerKeys,
        redactedConfig,
        digest,
        risk: 'executable',
        requiresConfirmation: true,
        compatible: Boolean(definitionInput && !error),
        ...(error ? { error } : {}),
        syncStatus,
        ...(latestExisting
          ? {
              syncedRevision: latestExisting.serverRevision,
              syncedDigest: latestExisting.definitionDigest,
            }
          : {}),
      },
      definitionInput: error ? undefined : definitionInput,
    });
  }
  return candidates;
}

export function discoverUserHooks(
  settings: Record<string, unknown>,
  tenantId: string,
  workspaceId: string,
  existingManifest: ManagedHookManifest,
): InternalHookCandidate[] {
  const rawHooks = isPlainObject(settings['hooks']) ? settings['hooks'] : {};
  const latestCatalog = existingManifest.catalogs
    .filter(
      (entry) =>
        entry.tenantId === tenantId &&
        entry.workspaceId === workspaceId &&
        entry.catalogId === LOCAL_USER_HOOK_CATALOG_ID,
    )
    .sort((a, b) => b.catalogRevision - a.catalogRevision)[0];
  const existingByHookId = new Map<string, ManagedHookDefinition>(
    (latestCatalog?.hooks ?? []).map((hook) => [hook.hookId, hook]),
  );

  const candidates: InternalHookCandidate[] = [];
  for (const eventName of Object.keys(rawHooks).sort()) {
    if (!VALID_HOOK_EVENTS.has(eventName)) continue;
    const rawGroups = rawHooks[eventName];
    if (!Array.isArray(rawGroups)) continue;
    for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
      const group = rawGroups[groupIndex];
      if (!isPlainObject(group) || !Array.isArray(group['hooks'])) continue;
      const matcher =
        typeof group['matcher'] === 'string' ? group['matcher'] : undefined;
      const sequential = group['sequential'] === true;

      for (
        let hookIndex = 0;
        hookIndex < group['hooks'].length;
        hookIndex += 1
      ) {
        const rawHook = group['hooks'][hookIndex];
        const hookId = `${eventName}:${groupIndex}:${hookIndex}`;
        if (!isPlainObject(rawHook)) {
          candidates.push({
            asset: {
              hookId,
              eventName,
              ...(matcher !== undefined ? { matcher } : {}),
              hookType: 'unknown',
              summary: 'Invalid hook entry',
              envKeys: [],
              headerKeys: [],
              digest: sha256Json(['invalid-hook', hookId]),
              risk: 'executable',
              requiresConfirmation: true,
              compatible: false,
              error: 'Hook definition must be a JSON object.',
              syncStatus: 'not_synced',
            },
          });
          continue;
        }

        const hookType =
          typeof rawHook['type'] === 'string' ? rawHook['type'] : 'unknown';
        const name =
          typeof rawHook['name'] === 'string' && rawHook['name'].trim()
            ? rawHook['name']
            : undefined;
        const description =
          typeof rawHook['description'] === 'string'
            ? rawHook['description']
            : undefined;
        const statusMessage =
          typeof rawHook['statusMessage'] === 'string'
            ? rawHook['statusMessage']
            : undefined;
        const rawTimeout = rawHook['timeout'];
        const timeout =
          typeof rawTimeout === 'number' &&
          Number.isSafeInteger(rawTimeout) &&
          rawTimeout > 0 &&
          rawTimeout <= MAX_REQUEST_TIMEOUT_MS
            ? rawTimeout
            : undefined;
        const isAsync = rawHook['async'] === true;
        const failClosed = rawHook['failClosed'] === true;
        const envRecord = toStringRecord(rawHook['env']);
        const headersRecord = toStringRecord(rawHook['headers']);
        const envKeys = envRecord ? Object.keys(envRecord).sort() : [];
        const headerKeys = headersRecord
          ? Object.keys(headersRecord).sort()
          : [];

        let error: string | undefined;
        let summary = '';
        let config: ManagedHookDefinition['config'] | undefined;

        if (hookType === 'command') {
          const command = rawHook['command'];
          const shell = rawHook['shell'];
          if (
            typeof command !== 'string' ||
            !command.trim() ||
            command.includes('\0')
          ) {
            error = 'Command hook requires a non-empty command string.';
          } else if (
            shell !== undefined &&
            shell !== 'bash' &&
            shell !== 'powershell'
          ) {
            error = 'Command hook shell must be "bash" or "powershell".';
          } else if (envRecord === null) {
            error = 'Command hook env must be a string map without NUL bytes.';
          } else {
            summary = command;
            config = {
              type: HookType.Command,
              command,
              ...(name ? { name } : {}),
              ...(description ? { description } : {}),
              ...(statusMessage ? { statusMessage } : {}),
              ...(timeout !== undefined ? { timeout } : {}),
              ...(envRecord ? { env: envRecord } : {}),
              ...(shell ? { shell } : {}),
            };
          }
        } else if (hookType === 'http') {
          const rawUrl = rawHook['url'];
          if (isAsync) {
            error = 'Async execution is only supported for command hooks.';
          } else if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
            error = 'HTTP hook requires a valid http/https URL.';
          } else if (headersRecord === null) {
            error = 'HTTP hook headers must be a string map without NUL bytes.';
          } else {
            try {
              const parsed = new URL(rawUrl);
              if (
                !['http:', 'https:'].includes(parsed.protocol) ||
                parsed.username ||
                parsed.password
              ) {
                error =
                  'HTTP hook URL must use http/https without embedded credentials.';
              } else {
                const allowedEnvVars = Array.isArray(rawHook['allowedEnvVars'])
                  ? rawHook['allowedEnvVars'].filter(
                      (item): item is string => typeof item === 'string',
                    )
                  : undefined;
                const condition =
                  typeof rawHook['if'] === 'string' ? rawHook['if'] : undefined;
                summary = safeUrlHostSummary(rawUrl);
                config = {
                  type: HookType.Http,
                  url: rawUrl,
                  ...(name ? { name } : {}),
                  ...(description ? { description } : {}),
                  ...(statusMessage ? { statusMessage } : {}),
                  ...(condition !== undefined ? { if: condition } : {}),
                  ...(headersRecord ? { headers: headersRecord } : {}),
                  ...(allowedEnvVars ? { allowedEnvVars } : {}),
                  ...(timeout !== undefined ? { timeout } : {}),
                };
              }
            } catch {
              error = 'Invalid HTTP hook URL.';
            }
          }
        } else if (hookType === 'prompt') {
          const prompt = rawHook['prompt'];
          const model =
            typeof rawHook['model'] === 'string' ? rawHook['model'] : undefined;
          if (isAsync) {
            error = 'Async execution is only supported for command hooks.';
          } else if (typeof prompt !== 'string' || !prompt.trim()) {
            error = 'Prompt hook requires a non-empty prompt string.';
          } else {
            summary =
              prompt.length > 120 ? `${prompt.slice(0, 117)}...` : prompt;
            config = {
              type: HookType.Prompt,
              prompt,
              ...(name ? { name } : {}),
              ...(description ? { description } : {}),
              ...(statusMessage ? { statusMessage } : {}),
              ...(model ? { model } : {}),
              ...(timeout !== undefined ? { timeout } : {}),
            };
          }
        } else {
          error = `Hook type "${hookType}" cannot be bridged automatically to Managed Runtime.`;
        }

        const hookDefinition: ManagedHookDefinition | undefined =
          config && !error
            ? {
                hookId,
                eventName: eventName as HookEventName,
                ...(matcher !== undefined ? { matcher } : {}),
                sequential,
                onceKey: null,
                failClosed,
                async: isAsync,
                config,
                source: HooksConfigSource.User,
                sourceTrusted: true,
                enabled: true,
              }
            : undefined;

        const digest = hookDefinition
          ? sha256Json(hookDefinition)
          : sha256Json(['incompatible-hook', hookId, error]);
        const existingHook = existingByHookId.get(hookId);
        const existingDigest = existingHook
          ? sha256Json(existingHook)
          : undefined;
        const syncStatus: ManagedLocalAssetSyncStatus = existingDigest
          ? existingDigest === digest
            ? 'synced'
            : 'outdated'
          : 'not_synced';

        candidates.push({
          asset: {
            hookId,
            eventName,
            ...(matcher !== undefined ? { matcher } : {}),
            hookType,
            ...(name ? { name } : {}),
            summary: summary || error || hookId,
            envKeys,
            headerKeys,
            digest,
            risk: 'executable',
            requiresConfirmation: true,
            compatible: Boolean(hookDefinition),
            ...(error ? { error } : {}),
            syncStatus,
            ...(latestCatalog && existingDigest
              ? {
                  syncedCatalogRevision: latestCatalog.catalogRevision,
                  syncedDigest: existingDigest,
                }
              : {}),
          },
          hookDefinition,
        });
      }
    }
  }
  return candidates;
}
