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

export function isRecord(value: unknown): value is SettingsRoot {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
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

function record(value: unknown): SettingsRoot {
  return isRecord(value) ? value : {};
}

function get(root: SettingsRoot, path: readonly string[]): unknown {
  return getCommentJsonProperty(root, path);
}

/** The wire protocol and endpoint 0.28 gives an entry of `modelProviders`. */
export function resolveLegacyEntryRoute(
  settings: SettingsRoot,
  bucketId: string,
  entry: { readonly baseUrl?: unknown; readonly wireApi?: unknown },
): { protocol: Protocol; baseUrl: string } | undefined {
  const bucketProtocol =
    normalizeProtocol(record(settings['providerProtocol'])[bucketId]) ??
    normalizeProtocol(bucketId);
  if (!bucketProtocol) return undefined;
  const protocol =
    bucketProtocol === 'openai' &&
    isNonEmptyString(entry.wireApi) &&
    entry.wireApi.trim().toLowerCase() === 'responses'
      ? 'openai-responses'
      : bucketProtocol;
  const authBaseUrl = get(settings, ['security', 'auth', 'baseUrl']);
  const baseUrl = isNonEmptyString(entry.baseUrl)
    ? entry.baseUrl.trim()
    : bucketId === 'openai' && isNonEmptyString(authBaseUrl)
      ? authBaseUrl.trim()
      : DEFAULT_BASE_URL_BY_PROTOCOL[protocol];
  return { protocol, baseUrl };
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
}

export interface ModelLookup {
  readonly providers: SettingsRoot;
  readonly routes: readonly ModelRoute[];
  readonly selectedType: unknown;
}

function modelRoute(
  providerId: string,
  id: string,
  authType: Protocol,
  baseUrl: string,
  endpoint = baseUrl,
): ModelRoute {
  // Same as getModelPreferenceKey() in packages/core; only `openai` fills in a
  // default endpoint there.
  const route =
    endpoint ||
    (authType === 'openai' ? DEFAULT_BASE_URL_BY_PROTOCOL.openai : '');
  const suffix = route
    ? `#${createHash('sha256').update(route).digest('hex')}`
    : '';
  return {
    key: `${providerId}/${id}`,
    id,
    authType,
    baseUrl,
    preferenceKey: `${authType}/${encodeURIComponent(id)}${suffix}`,
  };
}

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
  const modelProviders = settings['modelProviders'] ?? user['modelProviders'];
  const legacy: SettingsRoot = {
    security: { auth },
    providerProtocol: settings['providerProtocol'] ?? user['providerProtocol'],
  };
  const matching = (protocol: Protocol, baseUrl: string) =>
    Object.entries(providers).filter(
      (entry): entry is [string, SettingsRoot] =>
        isRecord(entry[1]) &&
        providerProtocol(entry[1]) === protocol &&
        entry[1]['baseUrl'] === baseUrl,
    );
  const routes: ModelRoute[] = [];
  if (isRecord(modelProviders) && declaresChatModels(modelProviders)) {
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
        for (const [providerId, provider] of matching(
          route.protocol,
          route.baseUrl,
        )) {
          if (providerHasModel(provider, id)) {
            routes.push(modelRoute(providerId, id, route.protocol, baseUrl));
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
    for (const [providerId, provider] of matching(
      protocol,
      authBaseUrl || DEFAULT_BASE_URL_BY_PROTOCOL[protocol],
    )) {
      const models = Array.isArray(provider['models'])
        ? provider['models'].map((model) => record(model)['model'])
        : [];
      for (const id of new Set([provider['model'], ...models])) {
        if (isNonEmptyString(id)) {
          routes.push(modelRoute(providerId, id, protocol, '', authBaseUrl));
        }
      }
    }
  }
  return { providers, routes, selectedType: auth['selectedType'] };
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
  // An account model, such as one of the Qwen subscription.
  if (isAccountType(selectedType)) {
    return name;
  }
  const providers = Object.entries(lookup.providers).filter(
    (entry): entry is [string, SettingsRoot] => isRecord(entry[1]),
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
  const route = lookup.routes.find(({ key }) => key === name);
  if (
    route &&
    restoreModelName(
      { name: route.id, baseUrl: route.baseUrl },
      { ...lookup, selectedType: route.authType },
    ) === name
  ) {
    setCommentJsonProperty(root, ['model', 'name'], route.id);
    setCommentJsonProperty(root, ['model', 'baseUrl'], route.baseUrl);
    if (lookup.selectedType !== route.authType) {
      setCommentJsonProperty(
        root,
        ['security', 'auth', 'selectedType'],
        route.authType,
      );
    }
    return;
  }
  setCommentJsonProperty(root, ['model', 'name'], name);
  deleteCommentJsonProperty(root, ['model', 'baseUrl']);
  // A model with a route may have replaced the account's type before.
  if (name.startsWith(`${AuthType.QWEN_SUBSCRIPTION}/`)) {
    setCommentJsonProperty(
      root,
      ['security', 'auth', 'selectedType'],
      AuthType.QWEN_SUBSCRIPTION,
    );
  }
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
    const route = lookup.routes.find((r) => r.preferenceKey === key);
    if (route && isRecord(entry)) add(route.key, fromLegacyPreference(entry));
    else kernel.push([key, entry]);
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
    const { preferenceKey } =
      lookup.routes.find((route) => route.key === key) ?? {};
    // Providers that differ only in their credentials share one 0.28 key.
    const legacyKey =
      preferenceKey !== undefined &&
      lookup.routes.find((route) => route.preferenceKey === preferenceKey)
        ?.key === key
        ? preferenceKey
        : undefined;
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

/** `authType:model` and bare ids of 0.28 as the kernel names the model. */
function normalizeLegacyModelSelector(
  raw: string,
  { providers, routes }: ModelLookup,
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
  const provider = hasOwn(providers, prefix) ? providers[prefix] : undefined;
  if (isRecord(provider) && providerHasModel(provider, modelId)) {
    return `${prefix}/${modelId}`;
  }
  const route = routes.find((r) => r.authType === prefix && r.id === modelId);
  return route?.key ?? modelId;
}

const trimmedString = (value: unknown): string | undefined =>
  isNonEmptyString(value) ? value.trim() : undefined;
const booleanOnly = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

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
    decode: (value, lookup) =>
      isNonEmptyString(value)
        ? { model: normalizeLegacyModelSelector(value, lookup) }
        : undefined,
    encode: (value, _current, { routes }) => {
      const model = record(value)['model'];
      if (!isNonEmptyString(model)) return undefined;
      const route = routes.find(({ key }) => key === model);
      if (route) return `${route.authType}:${route.id}`;
      return model.includes('/') ? undefined : model;
    },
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
  return changed;
}
