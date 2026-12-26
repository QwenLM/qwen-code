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
export type LegacyMigrationScope = 'user' | 'project' | 'local';

export interface LegacyMigrationOptions {
  readonly mode: LegacyMigrationMode;
  readonly scope?: LegacyMigrationScope;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Declare an `openai` provider from OPENAI_* variables (memory, user scope). */
  readonly envAuth?: boolean;
}

const EXPLORE_AGENT_NAME = 'Explore';

const APPROVAL_MODE_MAP: Record<string, string> = {
  default: 'default',
  plan: 'plan',
  'auto-edit': 'accept_edits',
  acceptedits: 'accept_edits',
  accept_edits: 'accept_edits',
  auto: 'auto',
  yolo: 'bypass_permissions',
  bypasspermissions: 'bypass_permissions',
  bypass_permissions: 'bypass_permissions',
  dontask: 'dont_ask',
  dont_ask: 'dont_ask',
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

const ENV_PLACEHOLDER_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export function isRecord(
  value: unknown,
): value is Record<string | symbol, unknown> {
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

export function extractConfiguredModelName(
  target: Record<string | symbol, unknown>,
): string | undefined {
  const model = target['model'];
  if (isNonEmptyString(model)) {
    return model.trim();
  }
  if (isRecord(model) && isNonEmptyString(model['name'])) {
    return model['name'].trim();
  }
  return undefined;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function providerHasModel(
  provider: Record<string | symbol, unknown>,
  modelId: string,
): boolean {
  if (provider['model'] === modelId) return true;
  const models = provider['models'];
  if (!Array.isArray(models)) return false;
  return models.some((m) => isRecord(m) && m['model'] === modelId);
}

/**
 * Normalizes legacy 0.28 model selectors (e.g., `openai:qwen-turbo`) into
 * Harness-compatible model identifiers (`openai/qwen-turbo` or bare model id).
 */
function normalizeLegacyModelSelector(
  raw: string,
  providers: Record<string | symbol, unknown> | undefined,
): string {
  const trimmed = raw.trim();
  const colonIndex = trimmed.indexOf(':');
  if (colonIndex <= 0 || colonIndex === trimmed.length - 1) {
    return trimmed;
  }
  const prefix = trimmed.slice(0, colonIndex).trim();
  const modelId = trimmed.slice(colonIndex + 1).trim();
  if (!prefix || !modelId) {
    return trimmed;
  }
  if (providers && hasOwn(providers, prefix)) {
    const provider = providers[prefix];
    if (isRecord(provider) && providerHasModel(provider, modelId)) {
      return `${prefix}/${modelId}`;
    }
  }
  return modelId;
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
  visionOnly?: boolean;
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
    visionOnly: raw['visionOnly'] === true,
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
        seenIds: Set<string>;
      }

      const groups = new Map<string, Group>();

      for (const rawEntry of rawEntries) {
        const entry = parseLegacyModelEntry(rawEntry);
        if (!entry) continue;
        // Skip non-chat modality-only entries (voice/image/vision/realtime)
        if (
          entry.voiceOnly ||
          entry.imageOnly ||
          entry.visionOnly ||
          entry.realtimeOnly
        ) {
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
            seenIds: new Set(),
          };
          groups.set(groupKey, group);
        }
        if (group.seenIds.has(entry.id)) {
          continue;
        }
        group.seenIds.add(entry.id);
        group.entries.push(entry);
      }

      for (const group of groups.values()) {
        if (group.entries.length === 0) continue;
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
    // Harness custom provider parser requires `model` or `models[0].model`.
    const configuredModel = extractConfiguredModelName(target);
    if (configuredModel) {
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
        model: configuredModel,
        models: [{ model: configuredModel }],
      };
    }
  }

  if (Object.keys(builtProviders).length === 0) {
    return false;
  }

  target['providers'] = builtProviders;
  return true;
}

function findUniqueRoutingProvider(
  providers: Record<string | symbol, unknown>,
  rawModelSelector: string,
): { provider: Record<string | symbol, unknown>; modelId: string } | undefined {
  const providerEntries = Object.entries(providers).filter(([, value]) =>
    isRecord(value),
  ) as Array<[string, Record<string | symbol, unknown>]>;

  if (providerEntries.length === 0) {
    return undefined;
  }

  // Handle explicit `provider:model` or `provider/model` selectors safely
  const sepIndex =
    rawModelSelector.indexOf(':') > 0
      ? rawModelSelector.indexOf(':')
      : rawModelSelector.indexOf('/');
  if (sepIndex > 0 && sepIndex < rawModelSelector.length - 1) {
    const providerKey = rawModelSelector.slice(0, sepIndex).trim();
    const modelId = rawModelSelector.slice(sepIndex + 1).trim();
    if (hasOwn(providers, providerKey)) {
      const direct = providers[providerKey];
      if (isRecord(direct) && modelId && providerHasModel(direct, modelId)) {
        return { provider: direct, modelId };
      }
    }
  }

  const matched = providerEntries.filter(([, provider]) =>
    providerHasModel(provider, rawModelSelector),
  );

  if (matched.length === 1) {
    return { provider: matched[0]![1], modelId: rawModelSelector };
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
    const match = findUniqueRoutingProvider(providers, compactionModel.trim());
    if (match) {
      const routing = ensureObject(match.provider, 'routing');
      if (routing['compact'] === undefined) {
        routing['compact'] = match.modelId;
        changed = true;
      }
    }
  }

  const fastModel = target['fastModel'];
  if (isNonEmptyString(fastModel)) {
    const match = findUniqueRoutingProvider(providers, fastModel.trim());
    if (match) {
      const routing = ensureObject(match.provider, 'routing');
      for (const purpose of ['utility', 'session_title', 'summary'] as const) {
        if (routing[purpose] === undefined) {
          routing[purpose] = match.modelId;
          changed = true;
        }
      }
    }
  }

  return changed;
}

/**
 * Resolves `${ENV_VAR}` apiKey placeholders in memory for consumers such as
 * `createPublicProviders` / `readUserProviders` that read raw user settings
 * without running `resolveEnvVarsInObject`. Never called in `persist` mode so
 * plaintext secrets are never written to disk.
 */
function resolveProviderEnvApiKeysInMemory(
  target: Record<string | symbol, unknown>,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const providers = target['providers'];
  if (!isRecord(providers)) {
    return false;
  }
  const settingsEnv = isRecord(target['env']) ? target['env'] : undefined;
  let changed = false;
  for (const provider of Object.values(providers)) {
    if (!isRecord(provider) || typeof provider['apiKey'] !== 'string') {
      continue;
    }
    const match = ENV_PLACEHOLDER_PATTERN.exec(provider['apiKey'].trim());
    if (!match) continue;
    const varName = match[1]!;
    const processEnvVal = env[varName];
    const settingsEnvVal =
      settingsEnv && hasOwn(settingsEnv, varName)
        ? settingsEnv[varName]
        : undefined;
    const resolved =
      typeof processEnvVal === 'string' && processEnvVal.length > 0
        ? processEnvVal
        : typeof settingsEnvVal === 'string' && settingsEnvVal.length > 0
          ? settingsEnvVal
          : undefined;
    if (resolved !== undefined) {
      provider['apiKey'] = resolved;
      changed = true;
    }
  }
  return changed;
}

/**
 * 0.28 authenticated from OPENAI_API_KEY + OPENAI_MODEL (or QWEN_MODEL) +
 * OPENAI_BASE_URL alone. Declares that as an `openai` provider when the user
 * settings declare none. Each variable comes from `env`, then the settings
 * `env` block, the same order step 12 resolves the apiKey placeholder in. The
 * model follows 0.28's precedence: settings `model.name` over the environment.
 */
function addEnvOpenAIProvider(
  target: Record<string | symbol, unknown>,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const existingProviders = target['providers'];
  if (
    isRecord(existingProviders) &&
    Object.keys(existingProviders).length > 0
  ) {
    return false;
  }
  const settingsEnv = isRecord(target['env']) ? target['env'] : {};
  const lookup = (name: string): string | undefined =>
    [env[name], settingsEnv[name]].find(isNonEmptyString)?.trim();
  const apiKey = lookup('OPENAI_API_KEY');
  const baseUrl = lookup('OPENAI_BASE_URL');
  const envModel = lookup('OPENAI_MODEL') ?? lookup('QWEN_MODEL');
  if (!apiKey || !baseUrl || !envModel) {
    return false;
  }
  const configuredModel = extractConfiguredModelName(target);
  const model = configuredModel ?? envModel;
  target['providers'] = {
    openai: {
      protocol: 'openai',
      baseUrl,
      apiKey: '${OPENAI_API_KEY}',
      model,
      models: [{ model }],
    } satisfies CustomProviderSetting,
  };
  // The kernel reads model.name up to its first `/` as the provider, while
  // 0.28 sent ids such as OpenRouter's `openai/gpt-4o` as is.
  if (!configuredModel || configuredModel.includes('/')) {
    ensureObject(target, 'model')['name'] = `openai/${model}`;
  }
  return true;
}

/**
 * Applies idempotent 0.28 -> Harness settings migration in place.
 *
 * - Never overwrites an already-defined Harness key (new key always wins).
 * - Never deletes legacy 0.28 keys when `mode === 'persist'` so coexisting
 *   0.28 hosts (`qwen serve`, Web Shell, VS Code) continue to work.
 * - Skips security-widening migrations when `scope !== 'user'`.
 * - Sanitizes hard-conflict fields only when `mode === 'memory'`, and resolves
 *   `${ENV}` provider apiKeys only in memory for user settings: project and
 *   local settings are not trusted to send environment secrets to a baseUrl.
 */
export function applyLegacySettingsMigration(
  target: Record<string | symbol, unknown>,
  options: LegacyMigrationOptions,
): boolean {
  const scope = options.scope ?? 'user';
  const allowSecurityMigrations = scope === 'user';
  let changed = false;

  // 1. Providers (modelProviders + providerProtocol + security.auth.apiKey/baseUrl)
  if (migrateModelProviders(target)) {
    changed = true;
  }

  // 1b. OPENAI_* environment auth (user, in memory, opt-in): before routing
  // and before step 12 resolves the apiKey placeholder.
  if (
    options.mode === 'memory' &&
    allowSecurityMigrations &&
    options.envAuth &&
    addEnvOpenAIProvider(target, options.env ?? process.env)
  ) {
    changed = true;
  }

  // 2. Model routing (compactionModel, fastModel -> providers.<name>.routing)
  if (migrateModelRouting(target)) {
    changed = true;
  }

  // 3. tools.approvalMode -> general.defaultPermissionMode (user/local only)
  const tools = isRecord(target['tools']) ? target['tools'] : undefined;
  if (
    allowSecurityMigrations &&
    tools &&
    isNonEmptyString(tools['approvalMode'])
  ) {
    const mappedMode =
      APPROVAL_MODE_MAP[tools['approvalMode'].trim().toLowerCase()];
    if (mappedMode) {
      const general = ensureObject(target, 'general');
      if (general['defaultPermissionMode'] === undefined) {
        general['defaultPermissionMode'] = mappedMode;
        changed = true;
      }
    }
  }

  // 4. security.allowedHttpHookUrls -> allowedHttpHookUrls (user/local only)
  const security = isRecord(target['security'])
    ? target['security']
    : undefined;
  if (
    allowSecurityMigrations &&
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

  // 9. agents.crossSessionMessaging / crossSessionInbound -> security.crossSessionInbound
  const agents = isRecord(target['agents']) ? target['agents'] : undefined;
  if (agents) {
    if (allowSecurityMigrations) {
      // Master switch `crossSessionMessaging: false` takes precedence over inbound.
      if (agents['crossSessionMessaging'] === false) {
        const sec = ensureObject(target, 'security');
        if (sec['crossSessionInbound'] === undefined) {
          sec['crossSessionInbound'] = 'refuse';
          changed = true;
        }
      } else {
        const inbound = agents['crossSessionInbound'];
        if (
          typeof inbound === 'string' &&
          CROSS_SESSION_INBOUND_VALUES.has(
            inbound as CrossSessionInboundSetting,
          )
        ) {
          const sec = ensureObject(target, 'security');
          if (sec['crossSessionInbound'] === undefined) {
            sec['crossSessionInbound'] = inbound;
            changed = true;
          }
        }
      }
    }

    // 10. agents.builtin.exploreModel -> agents.overrides.Explore.modelConfig
    const builtin = isRecord(agents['builtin']) ? agents['builtin'] : undefined;
    if (builtin && isNonEmptyString(builtin['exploreModel'])) {
      const overrides = ensureObject(agents, 'overrides');
      const exploreOverride = ensureObject(overrides, EXPLORE_AGENT_NAME);
      if (exploreOverride['modelConfig'] === undefined) {
        const providers = isRecord(target['providers'])
          ? target['providers']
          : undefined;
        exploreOverride['modelConfig'] = {
          model: normalizeLegacyModelSelector(
            builtin['exploreModel'],
            providers,
          ),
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

  // 12. Memory-only sanitization & env expansion (never mutate on disk)
  if (options.mode === 'memory') {
    // The first settings format kept this switch at the top level.
    const version = target['$version'];
    const usageStatistics = target['usageStatisticsEnabled'];
    if (
      typeof usageStatistics === 'boolean' &&
      !(typeof version === 'number' && version >= 2)
    ) {
      const privacy = ensureObject(target, 'privacy');
      if (privacy['usageStatisticsEnabled'] === undefined) {
        privacy['usageStatisticsEnabled'] = usageStatistics;
        changed = true;
      }
    }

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

    if (
      allowSecurityMigrations &&
      resolveProviderEnvApiKeysInMemory(target, options.env ?? process.env)
    ) {
      changed = true;
    }
  }

  return changed;
}

/**
 * Strips single-line (`//`), multi-line (`/* *\/`) comments and trailing commas
 * from JSONC text while preserving string literals intact.
 */
export function stripJsonc(raw: string): string {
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
 * With `envAuth`, a missing file reads as `{}` so environment auth needs no file.
 */
export function adaptLegacySettingsText(
  rawJson: string | undefined,
  options: Omit<LegacyMigrationOptions, 'mode'> = {},
): string | undefined {
  if (rawJson === undefined && !options.envAuth) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(stripJsonc(rawJson ?? '{}'));
    if (!isRecord(parsed)) {
      return rawJson;
    }
    const changed = applyLegacySettingsMigration(parsed, {
      ...options,
      mode: 'memory',
    });
    return changed ? JSON.stringify(parsed) : rawJson;
  } catch {
    return rawJson;
  }
}
