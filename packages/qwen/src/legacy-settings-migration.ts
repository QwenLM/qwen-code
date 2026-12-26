/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CustomProviderModelSetting,
  CustomProviderSetting,
} from '@qwen-code/resource';
import {
  addNewKeys,
  createModelLookup,
  DEFAULT_BASE_URL_BY_PROTOCOL,
  dropRepeatedNewKeys,
  hasOwn,
  isNonEmptyString,
  isRecord,
  normalizeProtocol,
  providerHasModel,
  resolveLegacyEntryRoute,
  type LegacyMigrationScope,
  type ModelLookup,
  type Protocol,
  type SettingsRoot,
} from './legacy-settings-keys.js';

export type LegacyMigrationMode = 'persist' | 'memory';

export interface LegacyMigrationOptions {
  readonly mode: LegacyMigrationMode;
  readonly scope?: LegacyMigrationScope;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Declare an `openai` provider from OPENAI_* variables (memory, user scope). */
  readonly envAuth?: boolean;
  /** Raw user settings, whose providers name the models of project files. */
  readonly user?: SettingsRoot;
}

const DEFAULT_API_KEY_ENV_BY_PROTOCOL: Record<Protocol, string> = {
  openai: '${OPENAI_API_KEY}',
  'openai-responses': '${OPENAI_API_KEY}',
  anthropic: '${ANTHROPIC_API_KEY}',
  gemini: '${GEMINI_API_KEY}',
};

const DEFAULT_AUTH_TYPE_BY_PROTOCOL: Partial<
  Record<Protocol, NonNullable<CustomProviderSetting['authType']>>
> = {
  anthropic: 'api-key',
  gemini: 'google-api-key',
};

const ENV_PLACEHOLDER_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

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
        protocol: Protocol;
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

        const route = resolveLegacyEntryRoute(target, bucketId, entry);
        if (!route) continue;
        const { protocol: effectiveProtocol, baseUrl, usesAuth } = route;

        const apiKey = entry.envKey
          ? `\${${entry.envKey}}`
          : usesAuth && legacyAuthApiKey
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
 * `env` block, the same order step 4 resolves the apiKey placeholder in. The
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

type EnvAuthOptions = Pick<LegacyMigrationOptions, 'env' | 'envAuth'>;

/** 0.28 treats OPENAI_BASE_URL like security.auth.baseUrl. */
function withEnvEndpoint(settings: SettingsRoot): SettingsRoot {
  const openai = (settings['providers'] as SettingsRoot)['openai'];
  const security = isRecord(settings['security']) ? settings['security'] : {};
  const auth = isRecord(security['auth']) ? security['auth'] : {};
  return {
    ...settings,
    modelProviders: undefined,
    security: {
      ...security,
      auth: { ...auth, baseUrl: (openai as SettingsRoot)['baseUrl'] },
    },
  };
}

/** A copy of raw settings with the providers their 0.28 keys declare. */
function withDerivedProviders(
  settings: SettingsRoot,
  { envAuth, env }: EnvAuthOptions,
): SettingsRoot {
  const copy = structuredClone(settings);
  migrateModelProviders(copy);
  return envAuth && addEnvOpenAIProvider(copy, env ?? process.env)
    ? withEnvEndpoint(copy)
    : copy;
}

/**
 * {@link createModelLookup} for the raw content of a settings file. Providers
 * from the environment only serve to match names and never leave the lookup.
 */
export function createFileModelLookup(
  settings: SettingsRoot,
  { user, ...envAuth }: Pick<LegacyMigrationOptions, 'user'> & EnvAuthOptions,
): ModelLookup {
  return createModelLookup(
    withDerivedProviders(settings, user ? {} : envAuth),
    user && withDerivedProviders(user, envAuth),
  );
}

/**
 * Applies idempotent 0.28 -> Harness settings migration in place.
 *
 * - `persist` writes only providers and model routing, and drops new keys that
 *   repeat their 0.28 key. Everything else stays under the 0.28 keys on disk.
 * - Never overwrites an already-defined Harness key (new key always wins).
 * - Never deletes 0.28 keys, so coexisting 0.28 hosts (`qwen serve`, Web
 *   Shell, VS Code) continue to work.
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
  // and before step 4 resolves the apiKey placeholder.
  const usesEnvAuth =
    options.mode === 'memory' &&
    allowSecurityMigrations &&
    options.envAuth === true &&
    addEnvOpenAIProvider(target, options.env ?? process.env);
  if (usesEnvAuth) {
    changed = true;
  }

  // 2. Model routing (compactionModel, fastModel -> providers.<name>.routing)
  if (migrateModelRouting(target)) {
    changed = true;
  }

  const lookup = createModelLookup(
    usesEnvAuth ? withEnvEndpoint(target) : target,
    options.user && withDerivedProviders(options.user, options),
  );
  if (options.mode === 'persist') {
    // 3. Copies of 0.28 values that earlier versions wrote under the new keys
    // would hide later 0.28 edits.
    return (scope === 'user' && dropRepeatedNewKeys(target, lookup)) || changed;
  }

  // 3. Settings that 0.28 keeps under other keys or in another form
  if (addNewKeys(target, scope, lookup)) {
    changed = true;
  }

  // 4. Memory-only sanitization & env expansion (never mutate on disk)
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
