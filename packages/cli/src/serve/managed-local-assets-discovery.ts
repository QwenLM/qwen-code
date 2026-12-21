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
  collectDisabledHookEntries,
  isHookDisabledByList,
} from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/envVarResolver';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { redactMcpServersSetting } from '@qwen-code/serve/support/config/mcp-server-secrets.js';
import { getHomeEnvFallbackVars } from '@qwen-code/settings/config/environment.js';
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
const MCP_STDIO_SUPPORTED_FIELDS = new Set([
  'command',
  'args',
  'env',
  'type',
  'timeout',
  'discoveryTimeoutMs',
  'description',
  'includeTools',
]);
const MCP_HTTP_SUPPORTED_FIELDS = new Set([
  'url',
  'httpUrl',
  'headers',
  'type',
  'timeout',
  'discoveryTimeoutMs',
  'description',
  'includeTools',
]);
const MCP_SUPPORTED_TYPES = new Set(['stdio', 'sse', 'http']);
const MCP_ALL_SUPPORTED_FIELDS = new Set([
  ...MCP_STDIO_SUPPORTED_FIELDS,
  ...MCP_HTTP_SUPPORTED_FIELDS,
]);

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
  if (out['args'] !== undefined) {
    out['args'] = Array.isArray(out['args'])
      ? out['args'].map(() => '__redacted__')
      : '__redacted__';
  }
  for (const key of ['url', 'httpUrl']) {
    if (out[key] !== undefined) {
      out[key] =
        typeof out[key] === 'string'
          ? sanitizeInspectionUrl(out[key] as string)
          : '[invalid-url]';
    }
  }
  if (out['oauth'] !== undefined) {
    const oauth = out['oauth'];
    if (!isPlainObject(oauth)) {
      out['oauth'] = '__redacted__';
    } else {
      const nextOauth: Record<string, unknown> = { ...oauth };
      for (const key of [
        'authorizationUrl',
        'tokenUrl',
        'registrationUrl',
        'redirectUri',
      ]) {
        const value = nextOauth[key];
        if (value !== undefined) {
          nextOauth[key] =
            typeof value === 'string'
              ? sanitizeInspectionUrl(value)
              : '[invalid-url]';
        }
      }
      out['oauth'] = nextOauth;
    }
  }
  return out;
}

function unsupportedMcpFieldError(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  transport: 'stdio' | 'streamable-http' | 'sse',
): string | undefined {
  const unsupported = Object.keys(raw)
    .filter((key) => raw[key] !== undefined && !allowed.has(key))
    .sort();
  if (unsupported.length > 0) {
    return `MCP server uses host settings not supported by Managed Runtime: ${unsupported.join(', ')}.`;
  }
  const rawType = raw['type'];
  if (rawType !== undefined) {
    if (typeof rawType !== 'string' || !MCP_SUPPORTED_TYPES.has(rawType)) {
      return 'MCP server transport type is not supported by Managed Runtime.';
    }
    if (
      (transport === 'stdio' && rawType !== 'stdio') ||
      (transport !== 'stdio' && rawType === 'stdio')
    ) {
      return 'MCP server transport type does not match its endpoint configuration.';
    }
  }
  return undefined;
}

function extractMcpExtras(raw: Record<string, unknown>): {
  extras: {
    timeoutMs?: number;
    discoveryTimeoutMs?: number;
    description?: string;
    includeTools?: readonly string[];
  };
  error?: string;
} {
  const extras: {
    timeoutMs?: number;
    discoveryTimeoutMs?: number;
    description?: string;
    includeTools?: readonly string[];
  } = {};
  if (raw['timeout'] !== undefined) {
    const timeoutMs = Number(raw['timeout']);
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_REQUEST_TIMEOUT_MS
    ) {
      return {
        extras,
        error:
          'MCP timeout must be a positive integer within Managed Runtime limits.',
      };
    }
    extras.timeoutMs = timeoutMs;
  }
  if (raw['discoveryTimeoutMs'] !== undefined) {
    const discoveryTimeoutMs = Number(raw['discoveryTimeoutMs']);
    if (
      !Number.isSafeInteger(discoveryTimeoutMs) ||
      discoveryTimeoutMs < MANAGED_MCP_MIN_DISCOVERY_TIMEOUT_MS ||
      discoveryTimeoutMs > MANAGED_MCP_MAX_DISCOVERY_TIMEOUT_MS
    ) {
      return {
        extras,
        error:
          'MCP discoveryTimeoutMs must be an integer within Managed Runtime limits.',
      };
    }
    extras.discoveryTimeoutMs = discoveryTimeoutMs;
  }
  if (raw['description'] !== undefined) {
    const description = raw['description'];
    if (
      typeof description !== 'string' ||
      description.includes('\0') ||
      Buffer.byteLength(description, 'utf8') > MANAGED_MCP_MAX_DESCRIPTION_BYTES
    ) {
      return {
        extras,
        error: 'MCP description must be a bounded string without NUL bytes.',
      };
    }
    if (description.trim()) extras.description = description;
  }
  if (raw['includeTools'] !== undefined) {
    if (!isManagedMcpToolList(raw['includeTools'])) {
      return {
        extras,
        error: 'MCP includeTools must be an array of non-empty strings.',
      };
    }
    extras.includeTools = raw['includeTools'];
  }
  return { extras };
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
  const envFallback = getHomeEnvFallbackVars();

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

    const resolvedRaw = resolveEnvVarsInObject(raw, envFallback) as Record<
      string,
      unknown
    >;
    const envRecord = toStringRecord(resolvedRaw['env']);
    const headersRecord = toStringRecord(resolvedRaw['headers']);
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

    const unsupportedFields = Object.keys(raw)
      .filter(
        (key) => raw[key] !== undefined && !MCP_ALL_SUPPORTED_FIELDS.has(key),
      )
      .sort();
    let error: string | undefined = unsupportedFields.length
      ? `MCP server uses host settings not supported by Managed Runtime: ${unsupportedFields.join(', ')}.`
      : undefined;
    let transport: 'stdio' | 'streamable-http' | 'sse' | 'unknown' = 'unknown';
    let summary = '';
    let definitionInput:
      | Omit<
          ManagedMcpDefinition,
          'tenantId' | 'workspaceId' | 'serverRevision'
        >
      | undefined;

    if (!IDENTIFIER_RE.test(serverId)) {
      error ??=
        'Server name contains characters unsupported by Managed MCP IDs.';
    } else if (
      !error &&
      ((typeof resolvedRaw['httpUrl'] === 'string' &&
        resolvedRaw['httpUrl'].trim()) ||
        (typeof resolvedRaw['url'] === 'string' && resolvedRaw['url'].trim()))
    ) {
      const resolvedHttpUrl =
        typeof resolvedRaw['httpUrl'] === 'string' &&
        resolvedRaw['httpUrl'].trim()
          ? resolvedRaw['httpUrl'].trim()
          : undefined;
      const resolvedSseUrl =
        typeof resolvedRaw['url'] === 'string' && resolvedRaw['url'].trim()
          ? resolvedRaw['url'].trim()
          : undefined;
      const resolvedUrl = (resolvedHttpUrl ?? resolvedSseUrl)!;
      const rawUrlValue =
        resolvedHttpUrl !== undefined
          ? (raw['httpUrl'] ?? raw['url'])
          : (raw['url'] ?? raw['httpUrl']);
      transport = resolvedHttpUrl !== undefined ? 'streamable-http' : 'sse';
      try {
        const parsedUrl = new URL(resolvedUrl);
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
          summary =
            typeof rawUrlValue === 'string'
              ? sanitizeInspectionUrl(rawUrlValue.trim())
              : safeUrlHostSummary(resolvedUrl);
          const fieldsError = unsupportedMcpFieldError(
            resolvedRaw,
            MCP_HTTP_SUPPORTED_FIELDS,
            transport,
          );
          const extrasResult = extractMcpExtras(resolvedRaw);
          const combinedError = fieldsError ?? extrasResult.error;
          if (combinedError) {
            error = combinedError;
          } else {
            const baseFields = {
              serverId,
              transport,
              url: resolvedUrl,
              ...(headersRecord ? { headers: headersRecord } : {}),
              ...extrasResult.extras,
            };
            definitionInput = {
              ...baseFields,
              definitionDigest: sha256Json(baseFields),
            };
          }
        }
      } catch {
        error = 'Invalid MCP server URL.';
      }
    } else if (
      !error &&
      typeof resolvedRaw['command'] === 'string' &&
      resolvedRaw['command'].trim()
    ) {
      transport = 'stdio';
      const command = resolvedRaw['command'];
      const args = resolvedRaw['args'];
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
        const displayCommand =
          typeof raw['command'] === 'string' ? raw['command'] : command;
        summary = argList?.length
          ? `${displayCommand} (+${argList.length} args)`
          : displayCommand;
        const fieldsError = unsupportedMcpFieldError(
          resolvedRaw,
          MCP_STDIO_SUPPORTED_FIELDS,
          'stdio',
        );
        const extrasResult = extractMcpExtras(resolvedRaw);
        const combinedError = fieldsError ?? extrasResult.error;
        if (combinedError) {
          error = combinedError;
        } else {
          const baseFields = {
            serverId,
            transport: 'stdio' as const,
            command,
            ...(argList ? { args: argList } : {}),
            ...(envRecord ? { env: envRecord } : {}),
            ...extrasResult.extras,
          };
          definitionInput = {
            ...baseFields,
            definitionDigest: sha256Json(baseFields),
          };
        }
      }
    } else if (!error) {
      error = 'MCP server must define either command (stdio) or url/httpUrl.';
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
  const envFallback = getHomeEnvFallbackVars();
  const disabledSource = Array.isArray(rawHooks['disabled'])
    ? { disabled: resolveEnvVarsInObject(rawHooks['disabled'], envFallback) }
    : rawHooks;
  const disabledHookEntries = collectDisabledHookEntries([disabledSource]);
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
      const displayMatcher =
        typeof group['matcher'] === 'string' ? group['matcher'] : undefined;
      const matcher =
        displayMatcher === undefined
          ? undefined
          : (resolveEnvVarsInObject(displayMatcher, envFallback) as string);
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
              ...(displayMatcher !== undefined
                ? { matcher: displayMatcher }
                : {}),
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

        const resolvedHook = resolveEnvVarsInObject(
          rawHook,
          envFallback,
        ) as Record<string, unknown>;
        // Mirror the settings loader: display fields are synthesized from the
        // literal command/args, never trusted from settings.json.
        delete resolvedHook['commandForDisplay'];
        delete resolvedHook['argsForDisplay'];
        delete resolvedHook['urlForDisplay'];
        delete resolvedHook['promptForDisplay'];
        const hookType =
          typeof resolvedHook['type'] === 'string'
            ? resolvedHook['type']
            : 'unknown';
        if (
          hookType === 'command' &&
          typeof rawHook['command'] === 'string' &&
          typeof resolvedHook['command'] === 'string' &&
          resolvedHook['command'] !== rawHook['command']
        ) {
          resolvedHook['commandForDisplay'] = rawHook['command'];
        }
        if (
          hookType === 'command' &&
          Array.isArray(rawHook['args']) &&
          rawHook['args'].every((item) => typeof item === 'string') &&
          Array.isArray(resolvedHook['args'])
        ) {
          resolvedHook['argsForDisplay'] = [...rawHook['args']];
        }
        const name =
          typeof resolvedHook['name'] === 'string' &&
          resolvedHook['name'].trim()
            ? resolvedHook['name']
            : undefined;
        const displayName =
          typeof rawHook['name'] === 'string' && rawHook['name'].trim()
            ? rawHook['name']
            : name;
        const description =
          typeof resolvedHook['description'] === 'string'
            ? resolvedHook['description']
            : undefined;
        const statusMessage =
          typeof resolvedHook['statusMessage'] === 'string'
            ? resolvedHook['statusMessage']
            : undefined;
        const rawTimeout = resolvedHook['timeout'];
        const timeout =
          typeof rawTimeout === 'number' &&
          Number.isSafeInteger(rawTimeout) &&
          rawTimeout > 0 &&
          rawTimeout <= MAX_REQUEST_TIMEOUT_MS
            ? rawTimeout
            : undefined;
        const isAsync = resolvedHook['async'] === true;
        const failClosed = resolvedHook['failClosed'] === true;
        const envRecord = toStringRecord(resolvedHook['env']);
        const headersRecord = toStringRecord(resolvedHook['headers']);
        const envKeys = envRecord ? Object.keys(envRecord).sort() : [];
        const headerKeys = headersRecord
          ? Object.keys(headersRecord).sort()
          : [];

        let error: string | undefined;
        let summary = '';
        let config: ManagedHookDefinition['config'] | undefined;

        const disabledByHost =
          resolvedHook['enabled'] === false ||
          isHookDisabledByList(
            resolvedHook as unknown as HookConfig,
            eventName,
            matcher,
            disabledHookEntries,
          );
        if (disabledByHost) {
          error =
            'Hook is disabled on the host and cannot be synced as enabled.';
        } else {
          const unsupportedByType =
            hookType === 'command'
              ? ['args', 'if', 'onFailure']
              : hookType === 'prompt'
                ? ['if', 'onFailure']
                : hookType === 'http'
                  ? ['onFailure']
                  : [];
          const unsupportedFields = unsupportedByType.filter(
            (field) => resolvedHook[field] !== undefined,
          );
          if (unsupportedFields.length > 0) {
            error = `Hook uses host settings not supported by Managed Runtime: ${unsupportedFields.join(', ')}.`;
          }
        }

        if (hookType === 'command') {
          const command = resolvedHook['command'];
          const shell = resolvedHook['shell'];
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
            summary =
              typeof rawHook['command'] === 'string'
                ? rawHook['command']
                : command;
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
          const rawUrl = resolvedHook['url'];
          if (isAsync) {
            error = 'Async execution is only supported for command hooks.';
          } else if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
            error = 'HTTP hook requires a valid http/https URL.';
          } else if (headersRecord === null) {
            error = 'HTTP hook headers must be a string map without NUL bytes.';
          } else if (
            resolvedHook['allowedEnvVars'] !== undefined &&
            (!Array.isArray(resolvedHook['allowedEnvVars']) ||
              !resolvedHook['allowedEnvVars'].every(
                (item) =>
                  typeof item === 'string' &&
                  item.length > 0 &&
                  !item.includes('\0'),
              ))
          ) {
            error =
              'HTTP hook allowedEnvVars must be an array of non-empty strings without NUL bytes.';
          } else if (
            resolvedHook['if'] !== undefined &&
            typeof resolvedHook['if'] !== 'string'
          ) {
            error = 'HTTP hook if must be a string.';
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
                const allowedEnvVars = resolvedHook['allowedEnvVars'] as
                  | string[]
                  | undefined;
                const condition =
                  typeof resolvedHook['if'] === 'string'
                    ? resolvedHook['if']
                    : undefined;
                const displayUrl =
                  typeof rawHook['url'] === 'string' ? rawHook['url'] : rawUrl;
                summary = sanitizeInspectionUrl(displayUrl);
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
          const prompt = resolvedHook['prompt'];
          const model =
            typeof resolvedHook['model'] === 'string'
              ? resolvedHook['model']
              : undefined;
          if (isAsync) {
            error = 'Async execution is only supported for command hooks.';
          } else if (typeof prompt !== 'string' || !prompt.trim()) {
            error = 'Prompt hook requires a non-empty prompt string.';
          } else {
            const displayPrompt =
              typeof rawHook['prompt'] === 'string'
                ? rawHook['prompt']
                : prompt;
            summary =
              displayPrompt.length > 120
                ? `${displayPrompt.slice(0, 117)}...`
                : displayPrompt;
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
                ...(sequential
                  ? { sequentialGroup: `${eventName}:${groupIndex}` }
                  : {}),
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
            ...(displayMatcher !== undefined
              ? { matcher: displayMatcher }
              : {}),
            hookType,
            ...(displayName ? { name: displayName } : {}),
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
