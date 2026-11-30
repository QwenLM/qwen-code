/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CrossSessionInboundSetting,
  CustomProviderModelSetting,
  CustomProviderSetting,
} from '@qwen-code/resource';

export type LegacyMigrationMode = 'persist' | 'memory';

export interface LegacyMigrationOptions {
  readonly mode: LegacyMigrationMode;
}

const EXPLORE_AGENT_NAME = 'Explore';

const APPROVAL_MODE_MAP: Record<string, string> = {
  default: 'default',
  plan: 'plan',
  'auto-edit': 'acceptEdits',
  yolo: 'bypassPermissions',
};

const CROSS_SESSION_INBOUND_VALUES = new Set<CrossSessionInboundSetting>([
  'accept',
  'hold',
  'refuse',
]);

const DEFAULT_BASE_URL_BY_PROTOCOL: Record<
  NonNullable<CustomProviderSetting['protocol']>,
  string
> = {
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

const DEFAULT_API_KEY_ENV_BY_PROTOCOL: Record<
  NonNullable<CustomProviderSetting['protocol']>,
  string
> = {
  openai: '${OPENAI_API_KEY}',
  'openai-responses': '${OPENAI_API_KEY}',
  anthropic: '${ANTHROPIC_API_KEY}',
  gemini: '${GEMINI_API_KEY}',
};

const DEFAULT_AUTH_TYPE_BY_PROTOCOL: Partial<
  Record<
    NonNullable<CustomProviderSetting['protocol']>,
    NonNullable<CustomProviderSetting['authType']>
  >
> = {
  anthropic: 'api-key',
  gemini: 'google-api-key',
};

function isRecord(value: unknown): value is Record<string | symbol, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function ensureObject(
  parent: Record<string | symbol, unknown>,
  key: string,
): Record<string | symbol, unknown> {
  const existing = parent[key];
  if (isRecord(existing)) {
    return existing;
  }
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

function normalizeUiLanguage(raw: string): 'auto' | 'zh-CN' | 'en' | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === 'auto') return 'auto';
  if (
    lower === 'zh' ||
    lower === 'zh-cn' ||
    lower === 'zh_cn' ||
    lower === 'zh-hans'
  ) {
    return 'zh-CN';
  }
  if (lower === 'en' || lower === 'en-us' || lower === 'en_us') {
    return 'en';
  }
  return undefined;
}

function normalizeProtocol(
  raw: unknown,
): NonNullable<CustomProviderSetting['protocol']> | undefined {
  if (!isNonEmptyString(raw)) return undefined;
  switch (raw.trim().toLowerCase()) {
    case 'openai':
      return 'openai';
    case 'openai-responses':
    case 'responses':
      return 'openai-responses';
    case 'anthropic':
      return 'anthropic';
    case 'gemini':
      return 'gemini';
    default:
      return undefined;
  }
}

interface LegacyModelEntry {
  id: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
  wireApi?: string;
  fastOnly?: boolean;
  voiceOnly?: boolean;
  imageOnly?: boolean;
  realtimeOnly?: boolean;
  capabilities?: Record<string | symbol, unknown>;
  generationConfig?: Record<string | symbol, unknown>;
}

function parseLegacyModelEntry(raw: unknown): LegacyModelEntry | undefined {
  if (!isRecord(raw) || !isNonEmptyString(raw['id'])) {
    return undefined;
  }
  return {
    id: raw['id'].trim(),
    name: isNonEmptyString(raw['name']) ? raw['name'].trim() : undefined,
    baseUrl: isNonEmptyString(raw['baseUrl'])
      ? raw['baseUrl'].trim()
      : undefined,
    envKey: isNonEmptyString(raw['envKey']) ? raw['envKey'].trim() : undefined,
    wireApi: isNonEmptyString(raw['wireApi'])
      ? raw['wireApi'].trim().toLowerCase()
      : undefined,
    fastOnly: raw['fastOnly'] === true,
    voiceOnly: raw['voiceOnly'] === true,
    imageOnly: raw['imageOnly'] === true,
    realtimeOnly: raw['realtimeOnly'] === true,
    capabilities: isRecord(raw['capabilities'])
      ? raw['capabilities']
      : undefined,
    generationConfig: isRecord(raw['generationConfig'])
      ? raw['generationConfig']
      : undefined,
  };
}

function toHarnessModelSetting(
  entry: LegacyModelEntry,
): CustomProviderModelSetting {
  const model: CustomProviderModelSetting = {
    model: entry.id,
  };
  if (entry.name && entry.name !== entry.id) {
    model.displayName = entry.name;
  }
  const contextWindow = entry.generationConfig?.['contextWindowSize'];
  if (typeof contextWindow === 'number' && contextWindow > 0) {
    model.contextWindow = contextWindow;
  }
  if (entry.capabilities) {
    const caps: NonNullable<CustomProviderModelSetting['capabilities']> = {};
    if (typeof entry.capabilities['vision'] === 'boolean') {
      caps.vision = entry.capabilities['vision'];
    }
    if (typeof entry.capabilities['tools'] === 'boolean') {
      caps.tools = entry.capabilities['tools'];
    }
    if (Object.keys(caps).length > 0) {
      model.capabilities = caps;
    }
  }
  return model;
}

function allocateProviderKey(
  providers: Record<string, CustomProviderSetting>,
  preferred: string,
): string {
  if (!(preferred in providers)) {
    return preferred;
  }
  let suffix = 2;
  while (`${preferred}-${suffix}` in providers) {
    suffix += 1;
  }
  return `${preferred}-${suffix}`;
}

function migrateModelProviders(
  target: Record<string | symbol, unknown>,
): boolean {
  const existingProviders = target['providers'];
  if (
    isRecord(existingProviders) &&
    Object.keys(existingProviders).length > 0
  ) {
    return false;
  }

  const security = isRecord(target['security'])
    ? target['security']
    : undefined;
  const auth =
    security && isRecord(security['auth']) ? security['auth'] : undefined;
  const legacyAuthApiKey = isNonEmptyString(auth?.['apiKey'])
    ? auth['apiKey'].trim()
    : undefined;
  const legacyAuthBaseUrl = isNonEmptyString(auth?.['baseUrl'])
    ? auth['baseUrl'].trim()
    : undefined;

  const providerProtocol = isRecord(target['providerProtocol'])
    ? target['providerProtocol']
    : undefined;
  const modelProviders = isRecord(target['modelProviders'])
    ? target['modelProviders']
    : undefined;

  const builtProviders: Record<string, CustomProviderSetting> = {};

  if (modelProviders) {
    for (const [bucketId, rawEntries] of Object.entries(modelProviders)) {
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) continue;

      const bucketProtocol =
        normalizeProtocol(providerProtocol?.[bucketId]) ??
        normalizeProtocol(bucketId);
      if (!bucketProtocol) continue;

      interface Group {
        protocol: NonNullable<CustomProviderSetting['protocol']>;
        baseUrl: string;
        apiKey: string;
        entries: LegacyModelEntry[];
      }

      const groups = new Map<string, Group>();

      for (const rawEntry of rawEntries) {
        const entry = parseLegacyModelEntry(rawEntry);
        if (!entry) continue;
        // Skip non-chat modality-only entries (voice/image/realtime)
        if (entry.voiceOnly || entry.imageOnly || entry.realtimeOnly) {
          continue;
        }

        const effectiveProtocol: NonNullable<
          CustomProviderSetting['protocol']
        > =
          bucketProtocol === 'openai' && entry.wireApi === 'responses'
            ? 'openai-responses'
            : bucketProtocol;

        const baseUrl =
          entry.baseUrl ??
          (bucketId === 'openai' ? legacyAuthBaseUrl : undefined) ??
          DEFAULT_BASE_URL_BY_PROTOCOL[effectiveProtocol];

        const apiKey = entry.envKey
          ? `\${${entry.envKey}}`
          : bucketId === 'openai' && legacyAuthApiKey
            ? legacyAuthApiKey
            : DEFAULT_API_KEY_ENV_BY_PROTOCOL[effectiveProtocol];

        const groupKey = `${effectiveProtocol}\0${baseUrl}\0${apiKey}`;
        let group = groups.get(groupKey);
        if (!group) {
          group = {
            protocol: effectiveProtocol,
            baseUrl,
            apiKey,
            entries: [],
          };
          groups.set(groupKey, group);
        }
        group.entries.push(entry);
      }

      for (const group of groups.values()) {
        const preferredName =
          groups.size > 1 && group.protocol !== bucketProtocol
            ? `${bucketId}-${group.protocol}`
            : bucketId;
        const providerKey = allocateProviderKey(builtProviders, preferredName);
        const primaryModel =
          group.entries.find((e) => !e.fastOnly) ?? group.entries[0];

        const defaultAuthType = DEFAULT_AUTH_TYPE_BY_PROTOCOL[group.protocol];
        const provider: CustomProviderSetting = {
          protocol: group.protocol,
          ...(defaultAuthType ? { authType: defaultAuthType } : {}),
          baseUrl: group.baseUrl,
          apiKey: group.apiKey,
          ...(primaryModel ? { model: primaryModel.id } : {}),
          models: group.entries.map(toHarnessModelSetting),
        };
        builtProviders[providerKey] = provider;
      }
    }
  } else if (legacyAuthApiKey || legacyAuthBaseUrl) {
    const selectedProtocol =
      normalizeProtocol(auth?.['selectedType']) ?? 'openai';
    const defaultAuthType = DEFAULT_AUTH_TYPE_BY_PROTOCOL[selectedProtocol];
    const providerKey =
      selectedProtocol === 'openai-responses' ? 'openai' : selectedProtocol;
    builtProviders[providerKey] = {
      protocol: selectedProtocol,
      ...(defaultAuthType ? { authType: defaultAuthType } : {}),
      baseUrl:
        legacyAuthBaseUrl ?? DEFAULT_BASE_URL_BY_PROTOCOL[selectedProtocol],
      apiKey:
        legacyAuthApiKey ?? DEFAULT_API_KEY_ENV_BY_PROTOCOL[selectedProtocol],
    };
  }

  if (Object.keys(builtProviders).length === 0) {
    return false;
  }

  target['providers'] = builtProviders;
  return true;
}

function findUniqueRoutingProvider(
  providers: Record<string | symbol, unknown>,
  modelId: string,
): Record<string | symbol, unknown> | undefined {
  const providerEntries = Object.entries(providers).filter(([, value]) =>
    isRecord(value),
  ) as Array<[string, Record<string | symbol, unknown>]>;

  if (providerEntries.length === 0) {
    return undefined;
  }

  const matched = providerEntries.filter(([, provider]) => {
    if (provider['model'] === modelId) return true;
    const models = provider['models'];
    if (!Array.isArray(models)) return false;
    return models.some((m) => isRecord(m) && m['model'] === modelId);
  });

  if (matched.length === 1) {
    return matched[0]![1];
  }
  if (matched.length === 0 && providerEntries.length === 1) {
    return providerEntries[0]![1];
  }
  return undefined;
}

function migrateModelRouting(
  target: Record<string | symbol, unknown>,
): boolean {
  const providers = target['providers'];
  if (!isRecord(providers)) {
    return false;
  }

  let changed = false;

  const compactionModel = target['compactionModel'];
  if (isNonEmptyString(compactionModel)) {
    const provider = findUniqueRoutingProvider(
      providers,
      compactionModel.trim(),
    );
    if (provider) {
      const routing = ensureObject(provider, 'routing');
      if (routing['compact'] === undefined) {
        routing['compact'] = compactionModel.trim();
        changed = true;
      }
    }
  }

  const fastModel = target['fastModel'];
  if (isNonEmptyString(fastModel)) {
    const provider = findUniqueRoutingProvider(providers, fastModel.trim());
    if (provider) {
      const routing = ensureObject(provider, 'routing');
      for (const purpose of ['utility', 'session_title', 'summary'] as const) {
        if (routing[purpose] === undefined) {
          routing[purpose] = fastModel.trim();
          changed = true;
        }
      }
    }
  }

  return changed;
}

/**
 * Applies idempotent 0.28 -> Harness settings migration in place.
 *
 * - Never overwrites an already-defined Harness key (new key always wins).
 * - Never deletes legacy 0.28 keys when `mode === 'persist'` so coexisting
 *   0.28 hosts (`qwen serve`, Web Shell, VS Code) continue to work.
 * - Sanitizes known hard-conflict fields only when `mode === 'memory'`.
 */
export function applyLegacySettingsMigration(
  target: Record<string | symbol, unknown>,
  options: LegacyMigrationOptions,
): boolean {
  let changed = false;

  // 1. Providers (modelProviders + providerProtocol + security.auth.apiKey/baseUrl)
  if (migrateModelProviders(target)) {
    changed = true;
  }

  // 2. Model routing (compactionModel, fastModel -> providers.<name>.routing)
  if (migrateModelRouting(target)) {
    changed = true;
  }

  // 3. tools.approvalMode -> permissions.defaultMode
  const tools = isRecord(target['tools']) ? target['tools'] : undefined;
  if (tools && isNonEmptyString(tools['approvalMode'])) {
    const mappedMode = APPROVAL_MODE_MAP[tools['approvalMode'].trim()];
    if (mappedMode) {
      const permissions = ensureObject(target, 'permissions');
      if (permissions['defaultMode'] === undefined) {
        permissions['defaultMode'] = mappedMode;
        changed = true;
      }
    }
  }

  // 4. security.allowedHttpHookUrls -> allowedHttpHookUrls
  const security = isRecord(target['security'])
    ? target['security']
    : undefined;
  if (
    security &&
    Array.isArray(security['allowedHttpHookUrls']) &&
    security['allowedHttpHookUrls'].length > 0 &&
    target['allowedHttpHookUrls'] === undefined
  ) {
    target['allowedHttpHookUrls'] = [...security['allowedHttpHookUrls']];
    changed = true;
  }

  // 5. general.outputStyle -> outputStyle
  const general = isRecord(target['general']) ? target['general'] : undefined;
  if (
    general &&
    isNonEmptyString(general['outputStyle']) &&
    target['outputStyle'] === undefined
  ) {
    target['outputStyle'] = general['outputStyle'].trim();
    changed = true;
  }

  // 6. general.outputLanguage -> language (AI response language; skip 'auto')
  if (
    general &&
    isNonEmptyString(general['outputLanguage']) &&
    general['outputLanguage'].trim().toLowerCase() !== 'auto' &&
    target['language'] === undefined
  ) {
    target['language'] = general['outputLanguage'].trim();
    changed = true;
  }

  // 7. general.language -> ui.language (UI display language)
  if (general && isNonEmptyString(general['language'])) {
    const normalizedUiLang = normalizeUiLanguage(general['language']);
    if (normalizedUiLang) {
      const ui = ensureObject(target, 'ui');
      if (ui['language'] === undefined) {
        ui['language'] = normalizedUiLang;
        changed = true;
      }
    }
  }

  // 8. ui.statusLine -> statusLine (Harness only supports type: 'command')
  const ui = isRecord(target['ui']) ? target['ui'] : undefined;
  if (ui && isRecord(ui['statusLine']) && target['statusLine'] === undefined) {
    const statusLine = ui['statusLine'];
    if (
      statusLine['type'] === 'command' &&
      isNonEmptyString(statusLine['command'])
    ) {
      target['statusLine'] = {
        type: 'command',
        command: statusLine['command'].trim(),
      };
      changed = true;
    }
  }

  // 9. agents.crossSessionInbound / crossSessionMessaging -> security.crossSessionInbound
  const agents = isRecord(target['agents']) ? target['agents'] : undefined;
  if (agents) {
    const inbound = agents['crossSessionInbound'];
    if (
      typeof inbound === 'string' &&
      CROSS_SESSION_INBOUND_VALUES.has(inbound as CrossSessionInboundSetting)
    ) {
      const sec = ensureObject(target, 'security');
      if (sec['crossSessionInbound'] === undefined) {
        sec['crossSessionInbound'] = inbound;
        changed = true;
      }
    } else if (agents['crossSessionMessaging'] === false) {
      const sec = ensureObject(target, 'security');
      if (sec['crossSessionInbound'] === undefined) {
        sec['crossSessionInbound'] = 'refuse';
        changed = true;
      }
    }

    // 10. agents.builtin.exploreModel -> agents.overrides.Explore.modelConfig
    const builtin = isRecord(agents['builtin']) ? agents['builtin'] : undefined;
    if (builtin && isNonEmptyString(builtin['exploreModel'])) {
      const overrides = ensureObject(agents, 'overrides');
      const exploreOverride = ensureObject(overrides, EXPLORE_AGENT_NAME);
      if (exploreOverride['modelConfig'] === undefined) {
        exploreOverride['modelConfig'] = {
          model: builtin['exploreModel'].trim(),
        };
        changed = true;
      }
    }
  }

  // 11. context moved fields
  const context = isRecord(target['context']) ? target['context'] : undefined;
  if (context) {
    if (
      typeof context['loadFromIncludeDirectories'] === 'boolean' &&
      context['loadMemoryFromIncludeDirectories'] === undefined
    ) {
      context['loadMemoryFromIncludeDirectories'] =
        context['loadFromIncludeDirectories'];
      changed = true;
    }
    const fileFiltering = isRecord(context['fileFiltering'])
      ? context['fileFiltering']
      : undefined;
    if (
      fileFiltering &&
      typeof fileFiltering['respectQwenIgnore'] === 'boolean' &&
      fileFiltering['respectBrandIgnore'] === undefined
    ) {
      fileFiltering['respectBrandIgnore'] = fileFiltering['respectQwenIgnore'];
      changed = true;
    }
  }

  // 12. Memory-only sanitization for hard-conflict fields (never mutate on disk)
  if (options.mode === 'memory') {
    const skills = isRecord(target['skills']) ? target['skills'] : undefined;
    if (skills && Array.isArray(skills['enabled'])) {
      skills['enabled'] = true;
      changed = true;
    }

    const output = isRecord(target['output']) ? target['output'] : undefined;
    if (output && output['format'] === 'stream-json') {
      delete output['format'];
      changed = true;
    }
  }

  return changed;
}

/**
 * Strips single-line (`//`), multi-line (`/* *\/`) comments and trailing commas
 * from JSONC text while preserving string literals intact.
 */
function stripJsonc(raw: string): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas outside string literals
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let lookahead = j + 1;
      while (lookahead < out.length && /\s/.test(out[lookahead]!)) {
        lookahead += 1;
      }
      const nextToken = out[lookahead];
      if (nextToken === '}' || nextToken === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

/**
 * Adapts raw JSONC settings text in memory for Harness consumption.
 * Returns the original text untouched when no migration is needed or parsing fails.
 */
export function adaptLegacySettingsText(
  rawJson: string | undefined,
): string | undefined {
  if (rawJson === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(stripJsonc(rawJson));
    if (!isRecord(parsed)) {
      return rawJson;
    }
    const changed = applyLegacySettingsMigration(parsed, { mode: 'memory' });
    return changed ? JSON.stringify(parsed) : rawJson;
  } catch {
    return rawJson;
  }
}
