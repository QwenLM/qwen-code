/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CustomProviderSetting } from '@qwen-code/resource';
import {
  addProviders,
  dropRepeatedProviders,
  ensureObject,
  extractConfiguredModelName,
  resolveProviderEnvApiKeysInMemory,
  viewProviders,
  type ProviderIds,
} from './legacy-providers.js';
import {
  DEFAULT_BASE_URL_BY_PROTOCOL,
  addNewKeys,
  createModelLookup,
  dropRepeatedNewKeys,
  isNonEmptyString,
  isRecord,
  normalizeProtocol,
  providerHasModel,
  type LegacyMigrationScope,
  type ModelLookup,
  type SettingsRoot,
} from './legacy-settings-keys.js';
import { splitToolRules, stripCoreToolSpecifier } from './legacy-tool-names.js';

export interface LegacyMigrationOptions {
  readonly scope?: LegacyMigrationScope;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Declare an `openai` provider from OPENAI_* variables (user scope). */
  readonly envAuth?: boolean;
  /**
   * Keep the synthesized env-only `openai` provider out of `target.providers`
   * while still translating `model.name` and preferences against it.
   */
  readonly omitEnvProvider?: boolean;
  /** Raw user settings, whose providers name the models of project files. */
  readonly user?: SettingsRoot;
  /** The ids that the user file's providers keep while the process runs. */
  readonly providerIds?: ProviderIds;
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
  const security = isRecord(target['security']) ? target['security'] : {};
  const auth = isRecord(security['auth']) ? security['auth'] : {};
  const rawSelectedType = isNonEmptyString(auth['selectedType'])
    ? auth['selectedType'].trim()
    : undefined;
  const selectedProtocol =
    rawSelectedType !== undefined
      ? normalizeProtocol(rawSelectedType)
      : undefined;
  if (
    rawSelectedType !== undefined &&
    selectedProtocol !== 'openai' &&
    selectedProtocol !== 'openai-responses'
  ) {
    return false;
  }
  const settingsEnv = isRecord(target['env']) ? target['env'] : {};
  const lookup = (name: string): string | undefined =>
    [env[name], settingsEnv[name]].find(isNonEmptyString)?.trim();
  const apiKey = lookup('OPENAI_API_KEY');
  const wantsResponses =
    lookup('OPENAI_WIRE_API')?.toLowerCase() === 'responses';
  const protocol =
    selectedProtocol === 'openai-responses' ||
    (selectedProtocol === undefined && wantsResponses)
      ? 'openai-responses'
      : 'openai';
  const baseUrl =
    lookup('OPENAI_BASE_URL') ??
    (protocol === 'openai-responses' && wantsResponses
      ? DEFAULT_BASE_URL_BY_PROTOCOL['openai-responses']
      : undefined);
  const configuredModel = extractConfiguredModelName(target);
  const envModel = lookup('OPENAI_MODEL') ?? lookup('QWEN_MODEL');
  const model = configuredModel ?? envModel;
  if (!apiKey || !baseUrl || !model) {
    return false;
  }
  target['providers'] = {
    openai: {
      protocol,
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
 * Drops new keys that only repeat their 0.28 key from a user settings file.
 * Earlier versions copied them there, and they would hide later 0.28 edits.
 */
export function dropRepeatedSettings(root: SettingsRoot): boolean {
  const settings = dropRepeatedNewKeys(root, createViewLookup(root, {}));
  return dropRepeatedProviders(root) || settings;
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

function withEnvProvider(
  view: SettingsRoot,
  { envAuth, env }: EnvAuthOptions,
): SettingsRoot {
  if (!envAuth) return view;
  const copy = structuredClone(view);
  return addEnvOpenAIProvider(copy, env ?? process.env)
    ? withEnvEndpoint(copy)
    : view;
}

const viewUser = (user: SettingsRoot, options: LegacyMigrationOptions) =>
  withEnvProvider(
    { ...user, providers: viewProviders(user, options.providerIds) },
    options,
  );

/**
 * {@link createModelLookup} for a file whose `providers` are given, or else
 * derived from its content. Providers from the environment only serve to match
 * names and never leave the lookup.
 */
export function createViewLookup(
  settings: SettingsRoot,
  {
    user,
    providerIds,
    ...envAuth
  }: Pick<LegacyMigrationOptions, 'user' | 'providerIds'> & EnvAuthOptions,
  providers: SettingsRoot = viewProviders(
    settings,
    user ? undefined : providerIds,
  ),
): ModelLookup {
  return createModelLookup(
    withEnvProvider({ ...settings, providers }, user ? {} : envAuth),
    user && viewUser(user, { providerIds, ...envAuth }),
  );
}

/**
 * Resolves an in-memory env-only `openai` provider setting from raw user
 * settings and `OPENAI_*` variables, returning `undefined` whenever user
 * settings already declare any provider or env auth does not apply.
 */
export function resolveEnvOpenAIProviderSetting(
  raw: SettingsRoot,
  options: Pick<LegacyMigrationOptions, 'env' | 'providerIds'> = {},
  cliModel?: string,
): CustomProviderSetting | undefined {
  const copy = structuredClone(raw);
  const env = options.env ?? process.env;
  addProviders(copy, options.providerIds);
  if (!addEnvOpenAIProvider(copy, env)) {
    return undefined;
  }
  addProviders(copy, options.providerIds);
  resolveProviderEnvApiKeysInMemory(copy, env);
  const providers = copy['providers'];
  if (!isRecord(providers) || !isRecord(providers['openai'])) {
    return undefined;
  }
  const provider = providers['openai'] as unknown as CustomProviderSetting;
  const trimmedCliModel = cliModel?.trim();
  if (
    trimmedCliModel &&
    !trimmedCliModel.includes('/') &&
    !providerHasModel(provider as unknown as SettingsRoot, trimmedCliModel)
  ) {
    const models = Array.isArray(provider.models) ? provider.models : [];
    provider.models = [...models, { model: trimmedCliModel }];
  }
  return provider;
}

/**
 * Applies the 0.28 -> Harness settings migration in place, for the settings in
 * memory only: files keep the 0.28 keys.
 *
 * - Never overwrites an already-defined Harness key (new key always wins).
 * - Skips security-widening migrations when `scope !== 'user'`.
 * - Resolves `${ENV}` provider apiKeys only for user settings: project and
 *   local settings are not trusted to send environment secrets to a baseUrl.
 */
export function applyLegacySettingsMigration(
  target: SettingsRoot,
  options: LegacyMigrationOptions = {},
): boolean {
  const scope = options.scope ?? 'user';
  const env = options.env ?? process.env;
  const isUser = scope === 'user';
  const ids = isUser ? options.providerIds : undefined;

  // 1. Providers and model routing, then OPENAI_* environment auth (opt-in),
  // whose provider gets routing too.
  let changed = addProviders(target, ids);
  const hadEmptyProviders = isRecord(target['providers']);
  const usesEnvAuth =
    isUser && options.envAuth === true && addEnvOpenAIProvider(target, env);
  if (usesEnvAuth) {
    addProviders(target, ids);
    changed = true;
  }

  // 2. Settings that 0.28 keeps under other keys or in another form
  const lookup = createModelLookup(
    usesEnvAuth ? withEnvEndpoint(target) : target,
    options.user && viewUser(options.user, options),
  );
  if (addNewKeys(target, scope, lookup)) changed = true;

  // 3. Values the kernel keeps elsewhere or rejects. The first settings format
  // kept this switch at the top level.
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
  const tools = isRecord(target['tools']) ? target['tools'] : undefined;
  if (tools && Array.isArray(tools['core'])) {
    const rawCore = tools['core'];
    if (
      rawCore.some((entry) => typeof entry === 'string' && entry.includes('('))
    ) {
      const normalized: unknown[] = [];
      const seen = new Set<string>();
      for (const entry of rawCore) {
        if (typeof entry !== 'string') {
          normalized.push(entry);
          continue;
        }
        const parts = entry.trim() === '' ? [''] : splitToolRules(entry);
        for (const part of parts) {
          const base = stripCoreToolSpecifier(part);
          if (seen.has(base)) continue;
          seen.add(base);
          normalized.push(base);
        }
      }
      if (
        normalized.length !== rawCore.length ||
        normalized.some((item, idx) => item !== rawCore[idx])
      ) {
        tools['core'] = normalized;
        changed = true;
      }
    }
  }

  // 4. Environment expansion
  if (isUser && resolveProviderEnvApiKeysInMemory(target, env)) changed = true;

  if (usesEnvAuth && options.omitEnvProvider) {
    if (hadEmptyProviders) {
      target['providers'] = {};
    } else {
      delete target['providers'];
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
  options: LegacyMigrationOptions = {},
): string | undefined {
  if (rawJson === undefined && !options.envAuth) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(stripJsonc(rawJson ?? '{}'));
    if (!isRecord(parsed)) {
      return rawJson;
    }
    const changed = applyLegacySettingsMigration(parsed, options);
    return changed ? JSON.stringify(parsed) : rawJson;
  } catch {
    return rawJson;
  }
}
