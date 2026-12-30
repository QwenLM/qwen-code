/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  AuthType,
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  setCommentJsonProperty,
  toPlainJsonValue,
  type CrossSessionInboundSetting,
  type CustomProviderSetting,
} from '@qwen-code/resource';

export type SettingsRoot = Record<string | symbol, unknown>;
export type LegacyMigrationScope = 'user' | 'project' | 'local';
export type Protocol = NonNullable<CustomProviderSetting['protocol']>;

export const DEFAULT_BASE_URL_BY_PROTOCOL: Record<Protocol, string> = {
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

export const DEFAULT_API_KEY_ENV_BY_PROTOCOL: Record<Protocol, string> = {
  openai: '${OPENAI_API_KEY}',
  'openai-responses': '${OPENAI_API_KEY}',
  anthropic: '${ANTHROPIC_API_KEY}',
  gemini: '${GEMINI_API_KEY}',
};

export const ENV_PLACEHOLDER_PATTERN = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

export function isRecord(value: unknown): value is SettingsRoot {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function legacyProviderApiKey(
  protocol: Protocol,
  envKey?: unknown,
  authApiKey?: unknown,
): string {
  if (isNonEmptyString(envKey)) return `\${${envKey.trim()}}`;
  return isNonEmptyString(authApiKey)
    ? authApiKey.trim()
    : DEFAULT_API_KEY_ENV_BY_PROTOCOL[protocol];
}

export function resolveProviderEnvApiKey(
  apiKey: string,
  env: Readonly<Record<string, string | undefined>>,
  settingsEnv: SettingsRoot,
): string | undefined {
  const match = ENV_PLACEHOLDER_PATTERN.exec(apiKey.trim());
  if (!match) return undefined;
  const name = match[1]!;
  const fromEnvironment = env[name];
  if (typeof fromEnvironment === 'string' && fromEnvironment.length > 0) {
    return fromEnvironment;
  }
  const fromSettings = hasOwn(settingsEnv, name)
    ? settingsEnv[name]
    : undefined;
  return typeof fromSettings === 'string' && fromSettings.length > 0
    ? fromSettings
    : undefined;
}

export function normalizeProtocol(raw: unknown): Protocol | undefined {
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

export function normalizeLegacyModelId(modelId: string): string {
  return modelId.replace(/^(?:\$runtime\|[^|]*\|)+/, '').trim();
}

export function providerHasModel(
  provider: SettingsRoot,
  modelId: string,
): boolean {
  if (provider['model'] === modelId) return true;
  const models = provider['models'];
  if (!Array.isArray(models)) return false;
  return models.some((m) => isRecord(m) && m['model'] === modelId);
}

/** Whether `selectedType` is an account rather than a protocol. */
export function isAccountType(selectedType: unknown): boolean {
  return isNonEmptyString(selectedType) && !normalizeProtocol(selectedType);
}

const NOT_CHAT = [
  'voiceOnly',
  'imageOnly',
  'visionOnly',
  'realtimeOnly',
  'videoOnly',
];

/** Whether an entry serves another purpose, which the kernel has no models for. */
export function isNotChat(entry: SettingsRoot): boolean {
  return NOT_CHAT.some((flag) => entry[flag] === true);
}

/**
 * Whether `modelProviders` declares a chat model. Without one, 0.28 uses the
 * endpoint in `security.auth`; it leaves empty buckets behind when it deletes.
 */
export function declaresChatModels(modelProviders: unknown): boolean {
  return Object.values(record(modelProviders)).some(
    (entries) =>
      Array.isArray(entries) &&
      entries.some(
        (entry) =>
          isRecord(entry) && isNonEmptyString(entry['id']) && !isNotChat(entry),
      ),
  );
}

// The kernel offers the models of a Qoder account only while it is selected.
function isQoderAccount(selectedType: unknown): boolean {
  return isNonEmptyString(selectedType) && selectedType.startsWith('qoder-');
}

const SUBSCRIPTION_PREFIX = `${AuthType.QWEN_SUBSCRIPTION}/`;
/** The fixed endpoint of the Qwen subscription, the same on both sides. */
const SUBSCRIPTION_BASE_URL = 'https://api.qwen.ai/compatible-mode/v1';

function record(value: unknown): SettingsRoot {
  return isRecord(value) ? value : {};
}

function get(root: SettingsRoot, path: readonly string[]): unknown {
  return getCommentJsonProperty(root, path);
}

/**
 * The wire protocol and endpoint 0.28 gives an entry of `modelProviders`.
 * `usesAuth` tells whether `security.auth` fills in what the entry leaves out.
 */
export function resolveLegacyEntryRoute(
  settings: SettingsRoot,
  bucketId: string,
  entry: { readonly baseUrl?: unknown; readonly wireApi?: unknown },
): { protocol: Protocol; baseUrl: string; usesAuth: boolean } | undefined {
  const bucketProtocol =
    normalizeProtocol(record(settings['providerProtocol'])[bucketId]) ??
    normalizeProtocol(bucketId);
  if (!bucketProtocol) return undefined;
  const wireApi = isNonEmptyString(entry.wireApi)
    ? entry.wireApi.trim().toLowerCase()
    : undefined;
  let protocol = bucketProtocol;
  if (isOpenAIFamily(bucketProtocol)) {
    if (wireApi === 'responses') protocol = 'openai-responses';
    else if (wireApi === 'chat-completions') protocol = 'openai';
  }
  const auth = record(record(settings['security'])['auth']);
  const authType = isNonEmptyString(auth['selectedType'])
    ? normalizeProtocol(auth['selectedType'])
    : 'openai';
  const usesAuth =
    authType === protocol ||
    (authType !== undefined &&
      isOpenAIFamily(authType) &&
      isOpenAIFamily(protocol));
  const baseUrl = isNonEmptyString(entry.baseUrl)
    ? entry.baseUrl.trim()
    : usesAuth && isNonEmptyString(auth['baseUrl'])
      ? auth['baseUrl'].trim()
      : DEFAULT_BASE_URL_BY_PROTOCOL[protocol];
  return { protocol, baseUrl, usesAuth };
}

function isOpenAIFamily(protocol: Protocol): boolean {
  return protocol === 'openai' || protocol === 'openai-responses';
}

/** A kernel model that 0.28 can name too. */
interface ModelRoute {
  /** `provider/model`, as the kernel names it. */
  readonly key: string;
  readonly id: string;
  readonly authType: Protocol;
  /** What 0.28 pairs with `model.name`; empty for the default endpoint. */
  readonly baseUrl: string;
  /** The key of 0.28's `model.preferences`. */
  readonly preferenceKey: string;
  readonly matchesLegacyApiKey: boolean;
}

export interface ModelLookup {
  readonly providers: SettingsRoot;
  readonly routes: readonly ModelRoute[];
  readonly selectedType: unknown;
  readonly configuredModel?: string;
  readonly availableModelKeys?: ReadonlySet<string>;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// Same as getModelPreferenceKey() in packages/core.
function legacyPreferenceKey(
  authType: string,
  id: string,
  endpoint: string,
): string {
  const suffix = endpoint ? `#${sha256(endpoint)}` : '';
  return `${authType}/${encodeURIComponent(id)}${suffix}`;
}

const SUBSCRIPTION_KEY_SUFFIX = `#${sha256(SUBSCRIPTION_BASE_URL)}`;

/**
 * How the two sides name the declared models. `settings` must already carry
 * `providers`. Project and local files rarely declare any, so `user` fills in.
 */
export function createModelLookup(
  settings: SettingsRoot,
  user: SettingsRoot = {},
): ModelLookup {
  const providers = {
    ...record(user['providers']),
    ...record(settings['providers']),
  };
  const auth: SettingsRoot = {
    ...record(record(user['security'])['auth']),
    ...record(record(settings['security'])['auth']),
  };
  const settingsEnv = { ...record(user['env']), ...record(settings['env']) };
  const matchesLegacyApiKey = (provider: SettingsRoot, apiKey: string) =>
    provider['apiKey'] === apiKey ||
    (typeof provider['apiKey'] === 'string' &&
      provider['apiKey'] ===
        resolveProviderEnvApiKey(apiKey, process.env, settingsEnv));
  // 0.28 merges both files bucket by bucket.
  const modelProviders = {
    ...record(user['modelProviders']),
    ...record(settings['modelProviders']),
  };
  const legacy: SettingsRoot = {
    security: { auth },
    providerProtocol: {
      ...record(user['providerProtocol']),
      ...record(settings['providerProtocol']),
    },
  };
  const matching = (protocol: Protocol, baseUrl: string) =>
    Object.entries(providers).filter(
      (entry): entry is [string, SettingsRoot] =>
        entry[0] !== AuthType.QWEN_SUBSCRIPTION &&
        isRecord(entry[1]) &&
        providerProtocol(entry[1]) === protocol &&
        entry[1]['baseUrl'] === baseUrl,
    );
  const routes: ModelRoute[] = [];
  if (declaresChatModels(modelProviders)) {
    for (const [bucketId, entries] of Object.entries(modelProviders)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!isRecord(entry) || !isNonEmptyString(entry['id'])) continue;
        const id = entry['id'].trim();
        const route = resolveLegacyEntryRoute(legacy, bucketId, {
          baseUrl: entry['baseUrl'],
          wireApi: entry['wireApi'],
        });
        if (!route) continue;
        const baseUrl = isNonEmptyString(entry['baseUrl'])
          ? entry['baseUrl']
          : '';
        const apiKey = legacyProviderApiKey(
          route.protocol,
          entry['envKey'],
          route.usesAuth ? auth['apiKey'] : undefined,
        );
        for (const [providerId, provider] of matching(
          route.protocol,
          route.baseUrl,
        )) {
          if (providerHasModel(provider, id)) {
            // Only the registry's `openai` entries have a default endpoint.
            const endpoint =
              baseUrl ||
              (route.protocol === 'openai' ||
              route.baseUrl !== DEFAULT_BASE_URL_BY_PROTOCOL[route.protocol]
                ? route.baseUrl
                : '');
            routes.push({
              key: `${providerId}/${id}`,
              id,
              authType: route.protocol,
              baseUrl,
              preferenceKey: legacyPreferenceKey(route.protocol, id, endpoint),
              matchesLegacyApiKey: matchesLegacyApiKey(provider, apiKey),
            });
          }
        }
      }
    }
  } else if (
    isNonEmptyString(auth['apiKey']) ||
    isNonEmptyString(auth['baseUrl'])
  ) {
    // 0.28 sends any `model.name` to the endpoint in security.auth.
    const protocol = normalizeProtocol(auth['selectedType']) ?? 'openai';
    const authBaseUrl = isNonEmptyString(auth['baseUrl'])
      ? auth['baseUrl'].trim()
      : '';
    const apiKey = legacyProviderApiKey(protocol, undefined, auth['apiKey']);
    for (const [providerId, provider] of matching(
      protocol,
      authBaseUrl || DEFAULT_BASE_URL_BY_PROTOCOL[protocol],
    )) {
      const models = Array.isArray(provider['models'])
        ? provider['models'].map((model) => record(model)['model'])
        : [];
      for (const id of new Set([provider['model'], ...models])) {
        if (isNonEmptyString(id)) {
          routes.push({
            key: `${providerId}/${id}`,
            id,
            authType: protocol,
            baseUrl: '',
            preferenceKey: legacyPreferenceKey(protocol, id, authBaseUrl),
            matchesLegacyApiKey: matchesLegacyApiKey(provider, apiKey),
          });
        }
      }
    }
  }
  const name = record(settings['model'])['name'];
  return {
    providers,
    routes,
    selectedType: auth['selectedType'],
    configuredModel: isNonEmptyString(name) ? name.trim() : undefined,
  };
}

function providerProtocol(provider: SettingsRoot): Protocol {
  return normalizeProtocol(provider['protocol']) ?? 'openai';
}

/**
 * The kernel's `provider/model` for the `model` block on disk. 0.28 stores a
 * bare id, which may itself contain a slash, with the endpoint in `baseUrl`.
 */
export function restoreModelName(
  model: unknown,
  lookup: ModelLookup,
): string | undefined {
  if (!isRecord(model) || !isNonEmptyString(model['name'])) return undefined;
  const name = model['name'].trim();
  const { selectedType } = lookup;
  const providers = Object.entries(lookup.providers).filter(
    (entry): entry is [string, SettingsRoot] =>
      entry[0] !== AuthType.QWEN_SUBSCRIPTION && isRecord(entry[1]),
  );
  // 0.28 always writes baseUrl next to the name, if only as an empty string.
  if (
    typeof model['baseUrl'] !== 'string' &&
    providers.some(
      ([id, provider]) =>
        name.startsWith(`${id}/`) &&
        providerHasModel(provider, name.slice(id.length + 1)),
    )
  ) {
    return name;
  }
  if (selectedType === AuthType.QWEN_SUBSCRIPTION) {
    return name.startsWith(SUBSCRIPTION_PREFIX)
      ? name
      : `${SUBSCRIPTION_PREFIX}${name}`;
  }
  // A bare model of another account.
  if (isAccountType(selectedType)) return name;
  const declaring = providers.filter(([, provider]) =>
    providerHasModel(provider, name),
  );
  const sameType = declaring.filter(
    ([, provider]) =>
      providerProtocol(provider) === normalizeProtocol(selectedType),
  );
  const candidates = sameType.length > 0 ? sameType : declaring;
  // No endpoint means the entry without one, which has a default endpoint here.
  const endpoint = isNonEmptyString(model['baseUrl']) ? model['baseUrl'] : '';
  const route = lookup.routes.find(
    ({ key, id, baseUrl }) =>
      id === name &&
      baseUrl === endpoint &&
      candidates.some(([providerId]) => key === `${providerId}/${name}`),
  );
  if (route) return route.key;
  const match =
    candidates.find(
      ([, provider]) => provider['baseUrl'] === model['baseUrl'],
    ) ?? candidates[0];
  return match ? `${match[0]}/${name}` : name;
}

/** Writes `model.name` as 0.28 stores it, or as is when 0.28 cannot name it. */
export function storeModelName(
  root: SettingsRoot,
  name: string,
  lookup: ModelLookup,
): void {
  const { selectedType } = lookup;
  // 0.28 does not start with this type, and dropping it would hide the
  // account's models in the kernel.
  const keepsAccount = isQoderAccount(selectedType);
  const route = lookup.routes.find(({ key }) => key === name);
  if (
    route &&
    !keepsAccount &&
    restoreModelName(
      { name: route.id, baseUrl: route.baseUrl },
      { ...lookup, selectedType: route.authType },
    ) === name
  ) {
    setCommentJsonProperty(root, ['model', 'name'], route.id);
    setCommentJsonProperty(root, ['model', 'baseUrl'], route.baseUrl);
    if (selectedType !== route.authType) {
      setCommentJsonProperty(
        root,
        ['security', 'auth', 'selectedType'],
        route.authType,
      );
    }
    return;
  }
  if (name.startsWith(SUBSCRIPTION_PREFIX) && !keepsAccount) {
    const id = name.slice(SUBSCRIPTION_PREFIX.length);
    setCommentJsonProperty(root, ['model', 'name'], id);
    setCommentJsonProperty(root, ['model', 'baseUrl'], SUBSCRIPTION_BASE_URL);
    setCommentJsonProperty(
      root,
      ['security', 'auth', 'selectedType'],
      AuthType.QWEN_SUBSCRIPTION,
    );
    return;
  }
  setCommentJsonProperty(root, ['model', 'name'], name);
  deleteCommentJsonProperty(root, ['model', 'baseUrl']);
}

function without(value: SettingsRoot, ...keys: string[]): SettingsRoot {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, entry]) => entry !== undefined && !keys.includes(key),
    ),
  );
}

// The kernel reads `thinking` before `enabled`, so a switch 0.28 flipped later
// must take the stale `thinking` out of the way.
function fromLegacyPreference(entry: SettingsRoot): SettingsRoot {
  const reasoning = entry['reasoning'];
  if (!isRecord(reasoning)) return entry;
  if (reasoning['enabled'] === false) {
    return { ...entry, reasoning: without(reasoning, 'thinking', 'effort') };
  }
  return reasoning['enabled'] === true &&
    record(reasoning['thinking'])['type'] === 'disabled'
    ? { ...entry, reasoning: without(reasoning, 'thinking') }
    : entry;
}

function toLegacyPreference(entry: SettingsRoot, old: unknown): SettingsRoot {
  const reasoning = entry['reasoning'];
  if (!isRecord(reasoning)) return without(entry);
  const thinking = record(reasoning['thinking'])['type'];
  const next =
    thinking === 'disabled'
      ? { ...without(reasoning, 'thinking'), enabled: false }
      : thinking !== undefined
        ? { ...reasoning, enabled: true }
        : reasoning;
  // 0.28 keeps the effort of a model whose reasoning is off.
  const effort = record(record(old)['reasoning'])['effort'];
  return without({
    ...entry,
    reasoning: without(
      next['enabled'] === false && effort !== undefined
        ? { effort, ...without(next) }
        : next,
    ),
  });
}

/** The kernel's key for a key of 0.28's `model.preferences`. */
function kernelPreferenceKey(
  key: string,
  { routes }: ModelLookup,
): string | undefined {
  if (
    key.startsWith(SUBSCRIPTION_PREFIX) &&
    key.endsWith(SUBSCRIPTION_KEY_SUFFIX)
  ) {
    try {
      return decodeURIComponent(key.slice(0, -SUBSCRIPTION_KEY_SUFFIX.length));
    } catch {
      return undefined;
    }
  }
  // Providers that differ only in their credentials share one 0.28 key, which
  // goes to the first.
  return routes.find(({ preferenceKey }) => preferenceKey === key)?.key;
}

/** The 0.28 key for a kernel key, if 0.28 can name the model. */
function legacyKeyOf(key: string, lookup: ModelLookup): string | undefined {
  const legacyKey = key.startsWith(SUBSCRIPTION_PREFIX)
    ? legacyPreferenceKey(
        AuthType.QWEN_SUBSCRIPTION,
        key.slice(SUBSCRIPTION_PREFIX.length),
        SUBSCRIPTION_BASE_URL,
      )
    : lookup.routes.find((route) => route.key === key)?.preferenceKey;
  return legacyKey !== undefined &&
    kernelPreferenceKey(legacyKey, lookup) === key
    ? legacyKey
    : undefined;
}

/** `model.preferences` under the kernel's keys; its own entries win. */
export function restorePreferences(
  preferences: unknown,
  lookup: ModelLookup,
): SettingsRoot | undefined {
  if (!isRecord(preferences)) return undefined;
  const view: SettingsRoot = {};
  const add = (key: string, entry: unknown) => {
    const known = view[key];
    view[key] =
      isRecord(known) && isRecord(entry) ? { ...known, ...entry } : entry;
  };
  const kernel: Array<[string, unknown]> = [];
  for (const [key, entry] of Object.entries(preferences)) {
    const kernelKey = kernelPreferenceKey(key, lookup);
    if (kernelKey !== undefined && isRecord(entry)) {
      add(kernelKey, fromLegacyPreference(entry));
    } else kernel.push([key, entry]);
  }
  for (const [key, entry] of kernel) add(key, entry);
  return view;
}

/** The inverse of {@link restorePreferences} for entries that changed. */
export function storePreferences(
  disk: SettingsRoot,
  before: SettingsRoot,
  after: SettingsRoot,
  lookup: ModelLookup,
): SettingsRoot {
  const result = { ...disk };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const entry = after[key];
    const legacyKey = legacyKeyOf(key, lookup);
    if (legacyKey === undefined || (entry !== undefined && !isRecord(entry))) {
      // Unchanged, and perhaps still under the 0.28 key of a deleted model.
      if (isDeepStrictEqual(before[key], entry)) continue;
      if (entry === undefined) delete result[key];
      else result[key] = entry;
      continue;
    }
    const old = disk[legacyKey];
    if (
      isDeepStrictEqual(before[key], entry) &&
      (disk[key] === undefined ||
        (isRecord(old) && !isDeepStrictEqual(fromLegacyPreference(old), entry)))
    ) {
      continue;
    }
    delete result[key];
    delete result[legacyKey];
    if (entry && Object.keys(without(entry)).length > 0) {
      result[legacyKey] = toLegacyPreference(entry, old);
    }
  }
  return result;
}

/** A setting both sides have under different keys. */
export interface MovedSetting {
  /** The kernel's key. */
  readonly next: readonly string[];
  /** Only the user file may set it through the 0.28 key. */
  readonly userOnly?: boolean;
  /** Whether the file has the 0.28 key, even with a value the kernel lacks. */
  present(root: SettingsRoot): boolean;
  /** The 0.28 value as the kernel's, undefined when the kernel lacks it. */
  read(root: SettingsRoot, lookup: ModelLookup): unknown;
  /** Best effort: callers check with `read` that the value survived. */
  write(root: SettingsRoot, value: unknown, lookup: ModelLookup): void;
  clear(root: SettingsRoot): void;
}

function moved(
  legacy: string,
  next: string,
  codec: {
    userOnly?: boolean;
    decode(value: unknown, lookup: ModelLookup): unknown;
    encode?(value: unknown, current: unknown, lookup: ModelLookup): unknown;
  },
): MovedSetting {
  const path = legacy.split('.');
  return {
    next: next.split('.'),
    userOnly: codec.userOnly,
    present: (root) => get(root, path) !== undefined,
    read: (root, lookup) => codec.decode(get(root, path), lookup),
    write: (root, value, lookup) => {
      const encoded = codec.encode
        ? codec.encode(value, get(root, path), lookup)
        : value;
      if (encoded !== undefined) setCommentJsonProperty(root, path, encoded);
    },
    clear: (root) => void deleteCommentJsonProperty(root, path),
  };
}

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

const LEGACY_APPROVAL_MODES: Record<string, string> = {
  default: 'default',
  plan: 'plan',
  auto: 'auto',
  accept_edits: 'auto-edit',
  bypass_permissions: 'yolo',
};

function lookupString(
  map: Record<string, string>,
  value: unknown,
): string | undefined {
  return typeof value === 'string' && hasOwn(map, value)
    ? map[value]
    : undefined;
}

function normalizeUiLanguage(
  raw: unknown,
): 'auto' | 'zh-CN' | 'en' | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toLowerCase()) {
    case 'auto':
      return 'auto';
    case 'zh':
    case 'zh-cn':
    case 'zh_cn':
    case 'zh-hans':
      return 'zh-CN';
    case 'en':
    case 'en-us':
    case 'en_us':
      return 'en';
    default:
      return undefined;
  }
}

const LEGACY_AUTH_TYPES: readonly string[] = [
  'openai',
  'openai-responses',
  'anthropic',
  'gemini',
  'vertex-ai',
  'qwen-oauth',
  AuthType.QWEN_SUBSCRIPTION,
];

/** A 0.28 selector (`authType:model` or a bare id) as the kernel's name. */
function normalizeLegacyModelSelector(
  raw: string,
  { providers, routes }: ModelLookup,
): string | undefined {
  // The 0.28 picker may append the endpoint after a NUL.
  const selector = raw.split('\0', 1)[0]!.trim();
  // The kernel has no `fast` alias.
  if (!selector || selector === 'fast') return undefined;
  const colonIndex = selector.indexOf(':');
  const prefix = selector.slice(0, Math.max(colonIndex, 0)).trim();
  const modelId = selector.slice(colonIndex + 1).trim();
  if (!prefix || !modelId) return selector;
  const provider = hasOwn(providers, prefix) ? providers[prefix] : undefined;
  if (isRecord(provider) && providerHasModel(provider, modelId)) {
    return `${prefix}/${modelId}`;
  }
  // Ids such as `gpt-4o:online` contain a colon themselves.
  if (!LEGACY_AUTH_TYPES.includes(prefix)) return selector;
  if (prefix === AuthType.QWEN_SUBSCRIPTION) return `${prefix}/${modelId}`;
  const route = routes.find((r) => r.authType === prefix && r.id === modelId);
  return route?.key ?? modelId;
}

const trimmedString = (value: unknown): string | undefined =>
  isNonEmptyString(value) ? value.trim() : undefined;
const booleanOnly = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;
const stringArrayOnly = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? [...value]
    : undefined;

const CROSS_SESSION_INBOUND_VALUES: readonly unknown[] = [
  'accept',
  'hold',
  'refuse',
] satisfies CrossSessionInboundSetting[];
const INBOUND = ['agents', 'crossSessionInbound'];
const MESSAGING = ['agents', 'crossSessionMessaging'];

/** `crossSessionMessaging: false` is 0.28's master switch over the policy. */
const crossSessionInbound: MovedSetting = {
  next: ['security', 'crossSessionInbound'],
  userOnly: true,
  present: (root) =>
    get(root, INBOUND) !== undefined || get(root, MESSAGING) === false,
  read: (root) => {
    if (get(root, MESSAGING) === false) return 'refuse';
    const inbound = get(root, INBOUND);
    return CROSS_SESSION_INBOUND_VALUES.includes(inbound) ? inbound : undefined;
  },
  write: (root, value) => {
    setCommentJsonProperty(root, INBOUND, value);
    if (value !== 'refuse' && get(root, MESSAGING) === false) {
      setCommentJsonProperty(root, MESSAGING, true);
    }
  },
  clear: (root) => {
    deleteCommentJsonProperty(root, INBOUND);
    if (get(root, MESSAGING) === false) {
      deleteCommentJsonProperty(root, MESSAGING);
    }
  },
};

export const MOVED_SETTINGS: readonly MovedSetting[] = [
  moved('tools.approvalMode', 'general.defaultPermissionMode', {
    userOnly: true,
    decode: (value) =>
      typeof value === 'string'
        ? lookupString(APPROVAL_MODE_MAP, value.trim().toLowerCase())
        : undefined,
    encode: (value) => lookupString(LEGACY_APPROVAL_MODES, value),
  }),
  // An empty list allows every URL in 0.28 and none in the kernel.
  moved('security.allowedHttpHookUrls', 'allowedHttpHookUrls', {
    userOnly: true,
    decode: (value) =>
      Array.isArray(value) && value.length > 0 ? value : undefined,
  }),
  moved('general.outputStyle', 'outputStyle', { decode: trimmedString }),
  moved('general.outputLanguage', 'language', {
    decode: (value) => {
      const language = trimmedString(value);
      return language?.toLowerCase() === 'auto' ? undefined : language;
    },
  }),
  moved('general.language', 'ui.language', {
    decode: normalizeUiLanguage,
    encode: (value) => (value === 'zh-CN' ? 'zh' : value),
  }),
  // The kernel only supports `type: 'command'`.
  moved('ui.statusLine', 'statusLine', {
    decode: (value) =>
      isRecord(value) &&
      value['type'] === 'command' &&
      isNonEmptyString(value['command'])
        ? { type: 'command', command: value['command'].trim() }
        : undefined,
    encode: (value, current) =>
      isRecord(value)
        ? {
            ...(isRecord(current) && current['type'] === 'command'
              ? toPlainJsonValue<SettingsRoot>(current)
              : { type: 'command' }),
            command: value['command'],
          }
        : undefined,
  }),
  crossSessionInbound,
  moved('agents.builtin.exploreModel', 'agents.overrides.Explore.modelConfig', {
    decode: (value, lookup) => {
      const model = isNonEmptyString(value)
        ? normalizeLegacyModelSelector(value, lookup)
        : undefined;
      return model === undefined ? undefined : { model };
    },
    encode: (value, _current, { routes }) => {
      const model = record(value)['model'];
      if (!isNonEmptyString(model)) return undefined;
      const route = routes.find(({ key }) => key === model);
      if (route) return `${route.authType}:${route.id}`;
      if (model.startsWith(SUBSCRIPTION_PREFIX)) {
        return model.replace('/', ':');
      }
      return model.includes('/') ? undefined : model;
    },
  }),
  moved('context.includeDirectories', 'permissions.additionalDirectories', {
    decode: stringArrayOnly,
  }),
  moved(
    'context.loadFromIncludeDirectories',
    'context.loadMemoryFromIncludeDirectories',
    { decode: booleanOnly },
  ),
  moved(
    'context.fileFiltering.respectQwenIgnore',
    'context.fileFiltering.respectBrandIgnore',
    { decode: booleanOnly },
  ),
];

export function movedSettingsFor(
  scope: LegacyMigrationScope,
): readonly MovedSetting[] {
  return scope === 'user'
    ? MOVED_SETTINGS
    : MOVED_SETTINGS.filter(({ userOnly }) => !userOnly);
}

/** Adds the kernel's key for every 0.28 value whose new key is not set. */
export function addNewKeys(
  root: SettingsRoot,
  scope: LegacyMigrationScope,
  lookup: ModelLookup,
): boolean {
  let changed = false;
  const set = (path: readonly string[], value: unknown) => {
    changed = setCommentJsonProperty(root, path, value) || changed;
  };
  for (const setting of movedSettingsFor(scope)) {
    const current = get(root, setting.next);
    // Resetting the last field leaves an empty object, which sets nothing.
    if (
      current !== undefined &&
      !(isRecord(current) && Object.keys(current).length === 0)
    ) {
      continue;
    }
    const value = setting.read(root, lookup);
    if (value !== undefined) set(setting.next, value);
  }
  const name = restoreModelName(root['model'], lookup);
  if (name !== undefined) set(['model', 'name'], name);
  const preferences = restorePreferences(
    get(root, ['model', 'preferences']),
    lookup,
  );
  if (preferences) set(['model', 'preferences'], preferences);
  return changed;
}

/** Drops new keys that only repeat the 0.28 value next to them. */
export function dropRepeatedNewKeys(
  root: SettingsRoot,
  lookup: ModelLookup,
): boolean {
  let changed = false;
  for (const setting of MOVED_SETTINGS) {
    const value = toPlainJsonValue(get(root, setting.next));
    if (
      value !== undefined &&
      isDeepStrictEqual(value, toPlainJsonValue(setting.read(root, lookup)))
    ) {
      changed = deleteCommentJsonProperty(root, setting.next) || changed;
    }
  }
  const path = ['model', 'preferences'];
  const preferences = get(root, path);
  for (const key of Object.keys(record(preferences))) {
    const legacyKey = legacyKeyOf(key, lookup);
    if (legacyKey === undefined || legacyKey === key) continue;
    const [entry, old] = [key, legacyKey].map((k) =>
      toPlainJsonValue(record(preferences)[k]),
    );
    if (isRecord(old) && isDeepStrictEqual(entry, fromLegacyPreference(old))) {
      changed = deleteCommentJsonProperty(root, [...path, key]) || changed;
    }
  }
  return changed;
}
