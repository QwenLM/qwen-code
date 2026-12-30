/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ConfigSource,
  HookType,
  isUserVisibleHook,
  type HookConfig,
  type HookRegistryEntry,
  type HttpHookConfig,
} from '@qwen-code/core';
import {
  STATUS_SCHEMA_VERSION,
  URL_AUTHORITY_RE,
  URL_PLACEHOLDER_USERINFO_RE,
  type ServeStatusCell,
} from './workspace-mcp-status.js';

export const HOOK_PUBLIC_PROJECTION = 'redacted-v1' as const;
export const REDACTED_URL_CREDENTIAL = '***REDACTED***';

const HOOK_ORIGINAL_VALUES = '__qwenOriginalValues';

const HOST_PLACEHOLDERS = /^\$(?:\{\w+\}|\w+)(?::(?:\d+|\$(?:\{\w+\}|\w+)))?$/;
const ENV_VAR_REFERENCE = /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/;
const DANGEROUS_VAR_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

export type ServeHookMatcherKind =
  | 'toolName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'commandName'
  | 'filePath';

export interface ServeHookEventMeta {
  description: string;
  matcherKind?: ServeHookMatcherKind;
}

export type ServeHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

export type ServeHookConfig =
  | {
      type: 'command';
      command: string;
      timeout?: number;
      hasCustomPath?: boolean;
      async?: boolean;
      shell?: 'bash' | 'powershell';
      statusMessage?: string;
      requiresCheckout?: boolean;
    }
  | {
      type: 'http';
      url: string;
      timeout?: number;
      allowedEnvVars?: string[];
      if?: string;
      statusMessage?: string;
      once?: boolean;
    }
  | {
      type: 'prompt';
      prompt: string;
      timeout?: number;
      model?: string;
      statusMessage?: string;
    }
  | {
      type: string;
      timeout?: number;
      statusMessage?: string;
    };

export interface ServeHookEntry {
  kind: 'hook';
  eventName: string;
  config: ServeHookConfig;
  source: ServeHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  publicProjection?: typeof HOOK_PUBLIC_PROJECTION;
  muteMessage?: string;
}

export type HookStatusSourceEntry = HookRegistryEntry & {
  readonly muteMessage?: string;
};

export interface ServeWorkspaceHooksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  disabled: boolean;
  hooks: ServeHookEntry[];
  events: Record<string, ServeHookEventMeta>;
  errors?: ServeStatusCell[];
}

export const WORKSPACE_HOOK_EVENTS: Record<string, ServeHookEventMeta> = {
  PreToolUse: { description: 'Before tool execution', matcherKind: 'toolName' },
  PostToolUse: { description: 'After tool execution', matcherKind: 'toolName' },
  PostToolUseFailure: {
    description: 'After tool execution fails',
    matcherKind: 'toolName',
  },
  Notification: {
    description: 'When notifications are sent',
    matcherKind: 'notificationType',
  },
  UserPromptSubmit: { description: 'When the user submits a prompt' },
  SessionStart: {
    description: 'When a new session is started',
    matcherKind: 'sessionTrigger',
  },
  Stop: { description: 'Right before Qwen Code concludes its response' },
  SubagentStart: {
    description: 'When a subagent is started',
    matcherKind: 'agentType',
  },
  SubagentStop: {
    description: 'Right before a subagent concludes its response',
    matcherKind: 'agentType',
  },
  PreCompact: {
    description: 'Before conversation compaction',
    matcherKind: 'trigger',
  },
  PostCompact: {
    description: 'After conversation compaction',
    matcherKind: 'trigger',
  },
  SessionEnd: {
    description: 'When a session is ending',
    matcherKind: 'sessionTrigger',
  },
  PermissionRequest: {
    description: 'When a permission dialog is displayed',
    matcherKind: 'toolName',
  },
  PermissionDenied: {
    description: 'When a tool call is denied',
    matcherKind: 'toolName',
  },
  StopFailure: {
    description: 'When the turn ends due to an API error',
    matcherKind: 'error',
  },
  InstructionsLoaded: {
    description: 'When an instruction or context file is loaded',
    matcherKind: 'filePath',
  },
  FileChanged: {
    description: 'When a watched file is added, changed, or deleted',
    matcherKind: 'filePath',
  },
  ConfigChange: { description: 'When configuration files change' },
  CwdChanged: { description: 'When the working directory changes' },
  TaskCreated: { description: 'When a background task is created' },
  TaskCompleted: { description: 'When a background task completes' },
  Setup: { description: 'When workspace setup runs' },
  QueryEnd: { description: 'When a model query finishes' },
  WorktreeCreate: { description: 'When a git worktree is created' },
  WorktreeRemove: { description: 'When a git worktree is removed' },
  Elicitation: { description: 'When an MCP server requests user input' },
  ElicitationResult: {
    description: 'After an MCP elicitation response is produced',
  },
};

export interface WorkspaceHooksHost {
  resolve(params: Record<string, unknown>): {
    readonly workspaceCwd: string;
    readonly hasSession: boolean;
    readonly getAllHooks?: () => readonly HookStatusSourceEntry[];
    readonly isAllHooksDisabled?: () => boolean;
  };
}

function mapHookSource(source: ConfigSource): ServeHookSource {
  switch (source) {
    case ConfigSource.Project:
    case ConfigSource.Local:
      return 'project';
    case ConfigSource.Plugins:
      return 'extensions';
    case ConfigSource.System:
      return 'system';
    case ConfigSource.User:
    case ConfigSource.Flag:
    default:
      return 'user';
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function sanitizeControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\x00]/g, '');
}

function hasEnvVarReferences(value: string): boolean {
  return ENV_VAR_REFERENCE.test(value);
}

function interpolateHookUrl(
  url: string,
  allowedVars: readonly string[],
): string {
  const interpolated = url.replace(
    /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g,
    (_match, varName: string) => {
      if (DANGEROUS_VAR_NAMES.has(varName)) return '';
      if (allowedVars.includes(varName)) {
        return process.env[varName] || '';
      }
      return '';
    },
  );
  return sanitizeControlChars(interpolated);
}

function getHookOriginalText(
  value: unknown,
  field: string,
): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const originals = (value as Record<string, unknown>)[HOOK_ORIGINAL_VALUES];
  if (typeof originals !== 'object' || originals === null) return undefined;
  const original = (originals as Record<string, unknown>)[field];
  return typeof original === 'string' ? original : undefined;
}

function getHookUrlTemplatePrefix(url: string): string | undefined {
  return /^(?:https?:\/\/\$\{\w+\}(?::\$\{\w+\})?@|\$(?:\{\w+\}|\w+)(?=[/?#]))/i.exec(
    url,
  )?.[0];
}

function getHookResolvedUrlPrefixLength(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const originals = (value as Record<string, unknown>)[HOOK_ORIGINAL_VALUES];
  if (typeof originals !== 'object' || originals === null) return undefined;
  const length = (originals as Record<string, unknown>)[
    'resolvedUrlPrefixLength'
  ];
  return typeof length === 'number' ? length : undefined;
}

function parsedUrlHasCredentials(url: string): boolean | undefined {
  try {
    const { protocol, username, password } = new URL(sanitizeControlChars(url));
    if (username || password) return true;
    return protocol === 'http:' || protocol === 'https:' ? false : undefined;
  } catch {
    return undefined;
  }
}

function extractEmbeddedAuthorityUserinfo(suffix: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const match = /^[\\/][\x00\t\r\n]*[\\/]([^\\/?#]*)@/.exec(suffix);
  if (!match) return undefined;
  const userinfo = match[1] ?? '';
  return userinfo.length > 0 && userinfo !== ':' ? userinfo : undefined;
}

export function hasUrlCredentials(url: string): boolean {
  if (typeof url !== 'string') return false;
  const parsed = parsedUrlHasCredentials(url);
  if (parsed !== undefined) return parsed;
  const [, prefix = '', authority = ''] = URL_AUTHORITY_RE.exec(url) ?? [];
  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = authority.slice(0, at);
    return userinfo.length > 0 && userinfo !== ':';
  }
  return (
    extractEmbeddedAuthorityUserinfo(
      url.slice(prefix.length + authority.length),
    ) !== undefined
  );
}

export function redactHookUrl(
  url: string,
  config: Pick<HttpHookConfig, 'url' | 'allowedEnvVars'> &
    Record<string, unknown>,
): string {
  const allowedEnvVars = Array.isArray(config.allowedEnvVars)
    ? config.allowedEnvVars
    : [];
  const runtimeUrl =
    typeof config.url === 'string' && hasEnvVarReferences(config.url)
      ? interpolateHookUrl(config.url, allowedEnvVars)
      : config.url;
  const configuredCredentials = parsedUrlHasCredentials(config.url);
  // Interpolation can move an apparent userinfo separator into the path.
  const hasCredentials =
    runtimeUrl === config.url ||
    (configuredCredentials === true &&
      URL_AUTHORITY_RE.exec(runtimeUrl)?.[2]?.includes('@'))
      ? configuredCredentials
      : (parsedUrlHasCredentials(runtimeUrl) ?? configuredCredentials);
  if (hasCredentials === false) return url;

  const templatePrefix = getHookUrlTemplatePrefix(url);
  const resolvedPrefixLength = getHookResolvedUrlPrefixLength(config);
  const templateDelimiter = templatePrefix
    ? url.charAt(templatePrefix.length)
    : '';
  // A literal delimiter keeps the suffix outside a complete base URL's authority.
  if (hasCredentials && templatePrefix && /[/?#]/.test(templateDelimiter)) {
    const base =
      url === config.url
        ? templatePrefix
        : resolvedPrefixLength !== undefined &&
            config.url[resolvedPrefixLength] === templateDelimiter
          ? config.url.slice(0, resolvedPrefixLength)
          : undefined;
    if (base !== undefined) {
      const expandedBase = interpolateHookUrl(base, allowedEnvVars);
      if (
        /^https?:/i.test(expandedBase.trimStart()) &&
        parsedUrlHasCredentials(expandedBase) === true
      ) {
        return url;
      }
    }
  }

  const [, prefix = '', authority = ''] = URL_AUTHORITY_RE.exec(url) ?? [];
  const at = authority.lastIndexOf('@');
  const userinfo = at < 0 ? authority : authority.slice(0, at);
  const host = authority.slice(at + 1);
  const placeholderUserinfo = URL_PLACEHOLDER_USERINFO_RE.test(userinfo);
  // A fully templated authority has no literal credentials to conceal.
  if (at >= 0 && placeholderUserinfo && HOST_PLACEHOLDERS.test(host)) {
    return url;
  }
  if (at < 0) {
    const suffix = url.slice(prefix.length + authority.length);
    if (hasCredentials === undefined) {
      // When neither URL parser can decide, still fail closed if a malformed
      // scheme/quoted wrapper hides an authority carrying literal userinfo.
      const embeddedUserinfo = extractEmbeddedAuthorityUserinfo(suffix);
      if (
        embeddedUserinfo !== undefined &&
        !URL_PLACEHOLDER_USERINFO_RE.test(embeddedUserinfo)
      ) {
        return REDACTED_URL_CREDENTIAL;
      }
      return url;
    }
    if (!hasCredentials) return url;
    // A placeholder prefix that already supplies scheme and userinfo leaves
    // `authority` as the literal host, with no literal credentials in `url`.
    if (
      url === config.url &&
      hasEnvVarReferences(prefix) &&
      !hasEnvVarReferences(authority) &&
      !suffix.includes('@')
    ) {
      const expandedPrefix = interpolateHookUrl(prefix, allowedEnvVars);
      if (
        expandedPrefix.includes('@') &&
        parsedUrlHasCredentials(`${expandedPrefix}h.invalid`) === true
      ) {
        return url;
      }
    }
    // Expansion can supply the separators, leaving no reliable userinfo span.
    if (suffix.includes('@') || hasEnvVarReferences(suffix)) {
      return REDACTED_URL_CREDENTIAL;
    }
  } else if (hasCredentials && hasEnvVarReferences(host)) {
    // Expansion after the last literal @ can extend the userinfo past it.
    const parts = authority.split('@').length;
    const hostParts = host.split(/\$(?:\{[^}]+\}|\w+)/);
    const hostPrefix = hostParts[0] ?? '';
    const [, configuredPrefix = '', configuredAuthority = ''] =
      URL_AUTHORITY_RE.exec(config.url) ?? [];
    const configuredAt = configuredAuthority.lastIndexOf('@');
    // With a fixed scheme, the userinfo's literal colon precedes its separator.
    const searchStart =
      placeholderUserinfo &&
      userinfo.includes(':') &&
      /^https?:\/\//i.test(prefix)
        ? configuredAuthority.indexOf(':') + 1
        : 0;
    const originalAtInConfiguredAuthority =
      templatePrefix?.length === prefix.length + at + 1 &&
      resolvedPrefixLength !== undefined
        ? resolvedPrefixLength - configuredPrefix.length - 1
        : configuredAuthority.indexOf(`@${hostPrefix}`, searchStart);
    const configuredHost =
      url === config.url
        ? host
        : configuredAt >= 0 && originalAtInConfiguredAuthority === configuredAt
          ? config.url.slice(configuredPrefix.length + configuredAt + 1)
          : undefined;
    const runtimeHost =
      configuredHost === undefined
        ? undefined
        : interpolateHookUrl(configuredHost, allowedEnvVars).split(
            /[\\/?#]/,
            1,
          )[0];
    if (
      [config.url, runtimeUrl].some((expanded) => {
        const expandedAuthority =
          URL_AUTHORITY_RE.exec(sanitizeControlChars(expanded))?.[2] ?? '';
        if (expandedAuthority.split('@').length <= parts) return false;
        if (!placeholderUserinfo) return true;
        if (runtimeHost !== undefined) return runtimeHost.includes('@');
        if (expanded !== config.url) return true;

        // Only literal pieces before the last host variable can turn into userinfo.
        const expandedUserinfo = expandedAuthority.slice(
          0,
          expandedAuthority.lastIndexOf('@'),
        );
        return hostParts
          .slice(0, -1)
          .map(sanitizeControlChars)
          .some((part) => part !== '' && expandedUserinfo.includes(part));
      })
    ) {
      return REDACTED_URL_CREDENTIAL;
    }
  }
  return !userinfo || userinfo === ':' || placeholderUserinfo
    ? url
    : `${prefix}${REDACTED_URL_CREDENTIAL}${url.slice(prefix.length + userinfo.length)}`;
}

function hasMapEntries(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}

export function mayContainExpandedHookSecrets(config: HookConfig): boolean {
  const raw = config as unknown as Record<string, unknown>;
  return (
    Object.hasOwn(config, HOOK_ORIGINAL_VALUES) ||
    getHookOriginalText(config, 'matcher') !== undefined ||
    (config.type === HookType.Command &&
      (raw['args'] !== undefined ||
        'commandForDisplay' in raw ||
        typeof config.command !== 'string' ||
        config.command.includes('$') ||
        hasMapEntries(config.env))) ||
    (config.type === HookType.Http &&
      ('urlForDisplay' in raw ||
        hasMapEntries(config.headers) ||
        typeof config.url !== 'string' ||
        // Refused HTTP hook requests can echo the URL after runtime interpolation.
        hasEnvVarReferences(config.url) ||
        hasUrlCredentials(config.url))) ||
    ((config.type === HookType.Prompt || config.type === HookType.Agent) &&
      'promptForDisplay' in raw)
  );
}

export function sanitizeWireMuteMessage(
  message: string | undefined,
  config: HookConfig,
  matcherExpanded = false,
): string | undefined {
  if (typeof message !== 'string' || message.length === 0) return undefined;
  return !matcherExpanded && !mayContainExpandedHookSecrets(config)
    ? message
    : undefined;
}

export function serializeKernelHookConfig(config: HookConfig): ServeHookConfig {
  switch (config.type) {
    case HookType.Command: {
      const hasCustomPath =
        config.env !== undefined &&
        config.env !== null &&
        typeof config.env === 'object' &&
        Object.keys(config.env).some((key) =>
          process.platform === 'win32' ? /^path$/i.test(key) : key === 'PATH',
        );
      const timeout = finiteNumber(config.timeout);
      const requiresCheckout = (config as { requiresCheckout?: unknown })
        .requiresCheckout;
      return {
        type: 'command',
        command: config.command,
        ...(hasCustomPath ? { hasCustomPath: true } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(typeof config.async === 'boolean' ? { async: config.async } : {}),
        ...(config.shell === 'bash' || config.shell === 'powershell'
          ? { shell: config.shell }
          : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
        ...(typeof requiresCheckout === 'boolean' ? { requiresCheckout } : {}),
      };
    }
    case HookType.Http: {
      const timeout = finiteNumber(config.timeout);
      const rawConfig = config as HttpHookConfig & Record<string, unknown>;
      const rawUrl = typeof config.url === 'string' ? config.url : '';
      const displayUrl =
        getHookOriginalText(config, 'url') ??
        (typeof rawConfig['urlForDisplay'] === 'string'
          ? rawConfig['urlForDisplay']
          : rawUrl);
      return {
        type: 'http',
        url: redactHookUrl(displayUrl, { ...rawConfig, url: rawUrl }),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(Array.isArray(config.allowedEnvVars)
          ? { allowedEnvVars: [...config.allowedEnvVars] }
          : {}),
        ...(typeof config.if === 'string' ? { if: config.if } : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
        ...(typeof config.once === 'boolean' ? { once: config.once } : {}),
      };
    }
    case HookType.Prompt:
    case HookType.Agent: {
      const timeout = finiteNumber(config.timeout);
      return {
        type: 'prompt',
        prompt: config.prompt,
        ...(timeout !== undefined ? { timeout } : {}),
        ...(typeof config.model === 'string' ? { model: config.model } : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    }
    default: {
      const timeout = finiteNumber(config.timeout);
      return {
        type: String(config.type),
        ...(timeout !== undefined ? { timeout } : {}),
        ...(typeof config.statusMessage === 'string'
          ? { statusMessage: config.statusMessage }
          : {}),
      };
    }
  }
}

export function projectHookEntries(
  entries: readonly HookStatusSourceEntry[],
  allHooksDisabled: boolean,
  options?: {
    readonly sourceOverride?: ServeHookSource;
    readonly includeNonUserVisible?: boolean;
  },
): ServeHookEntry[] {
  return entries
    .filter(
      (entry) =>
        (options?.includeNonUserVisible === true ||
          isUserVisibleHook(entry.source)) &&
        entry.config.type !== HookType.Runtime,
    )
    .map((entry): ServeHookEntry => {
      const originalMatcher =
        getHookOriginalText(entry, 'matcher') ??
        getHookOriginalText(entry.config, 'matcher');
      const matcherExpanded = originalMatcher !== undefined;
      const matcher =
        originalMatcher ??
        (typeof entry.matcher === 'string' && entry.matcher.length > 0
          ? entry.matcher
          : undefined);
      const muteMessage = sanitizeWireMuteMessage(
        entry.muteMessage,
        entry.config,
        matcherExpanded,
      );
      return {
        kind: 'hook',
        eventName: String(entry.eventName),
        config: serializeKernelHookConfig(entry.config),
        source: options?.sourceOverride ?? mapHookSource(entry.source),
        publicProjection: HOOK_PUBLIC_PROJECTION,
        ...(matcher ? { matcher } : {}),
        ...(typeof entry.sequential === 'boolean'
          ? { sequential: entry.sequential }
          : {}),
        ...(muteMessage !== undefined ? { muteMessage } : {}),
        enabled: !allHooksDisabled && entry.enabled,
      };
    });
}

export function projectWorkspaceHooksStatus(
  workspaceCwd: string,
  entries: readonly HookStatusSourceEntry[],
  allHooksDisabled: boolean,
): ServeWorkspaceHooksStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    disabled: allHooksDisabled,
    hooks: projectHookEntries(entries, allHooksDisabled),
    events: WORKSPACE_HOOK_EVENTS,
  };
}

export function handleWorkspaceHooksStatus(
  params: Record<string, unknown>,
  host: WorkspaceHooksHost,
): ServeWorkspaceHooksStatus {
  const resolved = host.resolve(params);
  if (!resolved.hasSession || !resolved.getAllHooks) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: false,
      disabled: false,
      hooks: [],
      events: WORKSPACE_HOOK_EVENTS,
    };
  }
  try {
    const disabled = resolved.isAllHooksDisabled?.() ?? false;
    return projectWorkspaceHooksStatus(
      resolved.workspaceCwd,
      resolved.getAllHooks(),
      disabled,
    );
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd: resolved.workspaceCwd,
      initialized: false,
      disabled: false,
      hooks: [],
      events: WORKSPACE_HOOK_EVENTS,
      errors: [
        {
          kind: 'hooks',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
