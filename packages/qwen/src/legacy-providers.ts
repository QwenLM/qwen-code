/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import {
  AuthType,
  deleteCommentJsonProperty,
  toPlainJsonValue,
  type CustomProviderModelSetting,
  type CustomProviderSetting,
} from '@qwen-code/resource';
import {
  DEFAULT_BASE_URL_BY_PROTOCOL,
  declaresChatModels,
  hasOwn,
  isNotChat,
  isNonEmptyString,
  isRecord,
  legacyProviderApiKey,
  normalizeLegacyModelId,
  normalizeProtocol,
  providerHasModel,
  resolveLegacyEntryRoute,
  resolveProviderEnvApiKey,
  type ModelLookup,
  type Protocol,
  type SettingsRoot,
} from './legacy-settings-keys.js';

export {
  DEFAULT_API_KEY_ENV_BY_PROTOCOL,
  ENV_PLACEHOLDER_PATTERN,
} from './legacy-settings-keys.js';

/**
 * The kernel id each route of `modelProviders` was first shown under. Ids are
 * numbered within a bucket, so without it, deleting one provider would rename
 * another one under a running session.
 */
export type ProviderIds = Map<string, string>;

const DEFAULT_AUTH_TYPE_BY_PROTOCOL: Partial<
  Record<Protocol, NonNullable<CustomProviderSetting['authType']>>
> = {
  anthropic: 'api-key',
  gemini: 'google-api-key',
};

export function ensureObject(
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

export interface LegacyModelEntry {
  id: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
  wireApi?: string;
  fastOnly?: boolean;
  /** Serves another purpose than chat, which the kernel has no models for. */
  notChat: boolean;
  capabilities?: Record<string | symbol, unknown>;
  generationConfig?: Record<string | symbol, unknown>;
}

export function parseLegacyModelEntry(
  raw: unknown,
): LegacyModelEntry | undefined {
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
    notChat: isNotChat(raw),
    capabilities: isRecord(raw['capabilities'])
      ? raw['capabilities']
      : undefined,
    generationConfig: isRecord(raw['generationConfig'])
      ? raw['generationConfig']
      : undefined,
  };
}

export function toHarnessModelSetting(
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

/** A kernel provider and the 0.28 settings it comes from. */
export interface DerivedProvider {
  readonly id: string;
  /** Undefined when `security.auth` alone declares it. */
  readonly bucketId?: string;
  /** Positions in the bucket, repeated models included. */
  readonly indices: readonly number[];
  readonly route: string;
  readonly setting: CustomProviderSetting;
}

export const providerRoute = (
  bucketId: string,
  protocol: string,
  baseUrl: string,
  apiKey: string,
): string => [bucketId, protocol, baseUrl, apiKey].join('\0');

interface Group {
  readonly bucketId?: string;
  readonly preferredId: string;
  readonly protocol: Protocol;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly indices: number[];
  readonly entries: LegacyModelEntry[];
}

function groupBucket(
  root: SettingsRoot,
  bucketId: string,
  rawEntries: readonly unknown[],
  authApiKey: string | undefined,
): Group[] {
  const groups = new Map<string, Omit<Group, 'preferredId'>>();
  for (const [index, rawEntry] of rawEntries.entries()) {
    const entry = parseLegacyModelEntry(rawEntry);
    if (!entry || entry.notChat) continue;
    const route = resolveLegacyEntryRoute(root, bucketId, entry);
    if (!route) continue;
    const { protocol, baseUrl, usesAuth } = route;
    const apiKey = legacyProviderApiKey(
      protocol,
      entry.envKey,
      usesAuth ? authApiKey : undefined,
    );
    const key = providerRoute(bucketId, protocol, baseUrl, apiKey);
    let group = groups.get(key);
    if (!group) {
      group = { bucketId, protocol, baseUrl, apiKey, indices: [], entries: [] };
      groups.set(key, group);
    }
    group.indices.push(index);
    if (!group.entries.some(({ id }) => id === entry.id)) {
      group.entries.push(entry);
    }
  }
  const bucketProtocol = resolveLegacyEntryRoute(root, bucketId, {})?.protocol;
  return [...groups.values()].map((group) => ({
    ...group,
    preferredId:
      groups.size > 1 && group.protocol !== bucketProtocol
        ? `${bucketId}-${group.protocol}`
        : bucketId,
  }));
}

/**
 * The providers that `modelProviders`, `providerProtocol` and `security.auth`
 * declare. One bucket holds a provider per protocol, endpoint and key.
 */
export function deriveProviders(
  root: SettingsRoot,
  ids: ProviderIds = new Map(),
): DerivedProvider[] {
  const security = isRecord(root['security']) ? root['security'] : {};
  const auth = isRecord(security['auth']) ? security['auth'] : {};
  const authApiKey = isNonEmptyString(auth['apiKey'])
    ? auth['apiKey'].trim()
    : undefined;
  const authBaseUrl = isNonEmptyString(auth['baseUrl'])
    ? auth['baseUrl'].trim()
    : undefined;
  const groups: Group[] = [];
  const modelProviders = root['modelProviders'];
  if (isRecord(modelProviders) && declaresChatModels(modelProviders)) {
    for (const [bucketId, entries] of Object.entries(modelProviders)) {
      if (Array.isArray(entries)) {
        groups.push(...groupBucket(root, bucketId, entries, authApiKey));
      }
    }
  } else if (authApiKey || authBaseUrl) {
    // Harness custom provider parser requires `model` or `models[0].model`.
    const id = extractConfiguredModelName(root);
    if (id) {
      const protocol = normalizeProtocol(auth['selectedType']) ?? 'openai';
      groups.push({
        preferredId: protocol === 'openai-responses' ? 'openai' : protocol,
        protocol,
        baseUrl: authBaseUrl ?? DEFAULT_BASE_URL_BY_PROTOCOL[protocol],
        apiKey: legacyProviderApiKey(protocol, undefined, authApiKey),
        indices: [],
        entries: [{ id, notChat: false }],
      });
    }
  }

  const routeOf = (group: Group) =>
    providerRoute(
      group.bucketId ?? '',
      group.protocol,
      group.baseUrl,
      group.apiKey,
    );
  const taken = new Map<string, Group>();
  for (const group of groups) {
    const known = ids.get(routeOf(group));
    if (known !== undefined && !taken.has(known)) taken.set(known, group);
  }
  const known = new Map([...taken].map(([id, group]) => [group, id]));
  return groups.map((group) => {
    let id = known.get(group);
    if (id === undefined) {
      id = group.preferredId;
      for (let suffix = 2; taken.has(id); suffix += 1) {
        id = `${group.preferredId}-${suffix}`;
      }
      taken.set(id, group);
    }
    const primary = group.entries.find((e) => !e.fastOnly) ?? group.entries[0]!;
    const authType = DEFAULT_AUTH_TYPE_BY_PROTOCOL[group.protocol];
    return {
      id,
      bucketId: group.bucketId,
      indices: group.indices,
      route: routeOf(group),
      setting: {
        protocol: group.protocol,
        ...(authType ? { authType } : {}),
        baseUrl: group.baseUrl,
        apiKey: group.apiKey,
        model: primary.id,
        models: group.entries.map(toHarnessModelSetting),
      },
    };
  });
}

/**
 * Whether an entry of `providers` only adds to a provider of `modelProviders`:
 * it names the route but has no key. Any other entry is a whole provider.
 */
export function isSupplement(value: unknown): value is SettingsRoot {
  return (
    isRecord(value) &&
    !hasOwn(value, 'apiKey') &&
    isNonEmptyString(value['protocol']) &&
    isNonEmptyString(value['baseUrl'])
  );
}

/** The provider a supplement belongs to; its own id may have been renumbered. */
export function findSupplemented(
  id: string,
  supplement: SettingsRoot,
  derived: readonly DerivedProvider[],
): DerivedProvider | undefined {
  const matches = derived.filter(
    ({ setting }) =>
      setting.protocol === supplement['protocol'] &&
      setting.baseUrl === String(supplement['baseUrl']).trim(),
  );
  const { envKey } = supplement;
  // Never on another key: that is a provider which happens to share the route.
  const candidates = isNonEmptyString(envKey)
    ? matches.filter(({ setting }) => setting.apiKey === `\${${envKey.trim()}}`)
    : matches;
  return (
    candidates.find((match) => match.id === id) ??
    (candidates.length === 1 ? candidates[0] : undefined)
  );
}

function mergeRecords(base: SettingsRoot, extra: SettingsRoot): SettingsRoot {
  const merged = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = hasOwn(base, key) ? base[key] : undefined;
    merged[key] =
      isRecord(current) && isRecord(value)
        ? mergeRecords(current, value)
        : value;
  }
  return merged;
}

/** Adds what 0.28 cannot express, except for models it no longer declares. */
function addSupplement(
  setting: SettingsRoot,
  supplement: SettingsRoot,
): SettingsRoot {
  const {
    model,
    models,
    routing,
    baseUrl: _baseUrl,
    envKey: _envKey,
    ...rest
  } = supplement;
  const extras = Array.isArray(models) ? models.filter(isRecord) : [];
  const merged = mergeRecords(setting, rest);
  if (isNonEmptyString(model) && providerHasModel(setting, model)) {
    merged['model'] = model;
  }
  if (isRecord(routing)) {
    merged['routing'] = Object.fromEntries(
      Object.entries(routing).filter(
        ([, id]) => isNonEmptyString(id) && providerHasModel(setting, id),
      ),
    );
  }
  merged['models'] = (setting['models'] as SettingsRoot[]).map((entry) => {
    const extra = extras.find((e) => e['model'] === entry['model']);
    return extra ? mergeRecords(entry, extra) : entry;
  });
  return merged;
}

const PROTOCOL_BY_SELECTOR_PREFIX = /^([a-z-]+):(.+)$/s;

/**
 * The provider that a `fastModel` or `compactionModel` names: `model`,
 * `provider:model`, `provider/model`, or 0.28's `authType:model`, optionally
 * followed by a NUL and the endpoint.
 */
export function findRoutingProvider(
  providers: SettingsRoot,
  rawSelector: string,
): { id: string; modelId: string } | undefined {
  const entries = Object.entries(providers).filter(
    (entry): entry is [string, SettingsRoot] => isRecord(entry[1]),
  );
  const [selector = '', endpoint] = rawSelector
    .split('\0')
    .map((part) => part.trim());

  const sepIndex =
    selector.indexOf(':') > 0 ? selector.indexOf(':') : selector.indexOf('/');
  if (!endpoint && sepIndex > 0 && sepIndex < selector.length - 1) {
    const id = selector.slice(0, sepIndex).trim();
    const modelId = selector.slice(sepIndex + 1).trim();
    const direct = hasOwn(providers, id) ? providers[id] : undefined;
    if (isRecord(direct) && modelId && providerHasModel(direct, modelId)) {
      return { id, modelId };
    }
  }

  const qualified = PROTOCOL_BY_SELECTOR_PREFIX.exec(selector);
  const protocol = normalizeProtocol(qualified?.[1]);
  const modelId = protocol ? qualified![2]!.trim() : selector;
  const declaring = entries.filter(
    ([, provider]) =>
      providerHasModel(provider, modelId) &&
      (!protocol ||
        (normalizeProtocol(provider['protocol']) ?? 'openai') === protocol),
  );
  // An endpoint nobody has must not hand the requests to another provider.
  // Without one, 0.28 takes the first model an `authType:` selector matches.
  const match = endpoint
    ? declaring.find(([, provider]) => provider['baseUrl'] === endpoint)
    : protocol || declaring.length === 1
      ? declaring[0]
      : undefined;
  return match && { id: match[0], modelId };
}

function normalizeRecordedEndpoint(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/**
 * The kernel's id for a recorded 0.x model. 0.x tries the recorded endpoint,
 * the entry without an explicit endpoint, then the first match of that type.
 */
export function findRecordedModel(
  { providers, routes, configuredModel, availableModelKeys }: ModelLookup,
  recorded: {
    readonly modelId: string;
    readonly authType?: string;
    readonly baseUrl?: string;
    readonly inferredProtocol?: string;
  },
): string | undefined {
  // A reply contains the full 0.x model id, which can itself contain a slash.
  const modelId = normalizeLegacyModelId(recorded.modelId);
  const protocol = normalizeProtocol(
    recorded.authType || recorded.inferredProtocol,
  );
  const selector = recorded.authType
    ? `${recorded.authType}:${modelId}`
    : modelId;
  const endpointModelId = protocol ? modelId : selector;
  const protocolProviders = Object.entries(providers).filter(
    (entry): entry is [string, SettingsRoot] =>
      isRecord(entry[1]) &&
      (!protocol ||
        (normalizeProtocol(entry[1]['protocol']) ?? 'openai') === protocol),
  );
  const candidates = protocolProviders.filter(([, provider]) =>
    providerHasModel(provider, endpointModelId),
  );
  const endpoint = recorded.baseUrl?.trim() ?? '';
  const normalizedEndpoint = normalizeRecordedEndpoint(endpoint);
  const exactEndpoint = (baseUrl: string) => baseUrl.trim() === endpoint;
  const equivalentEndpoint = (baseUrl: string) =>
    normalizeRecordedEndpoint(baseUrl) === normalizedEndpoint;
  const isAvailable = (key: string) =>
    !protocol || (availableModelKeys?.has(key) ?? true);
  // The Qwen account provider registers its models separately.
  const isProviderAvailable = (id: string) =>
    id === AuthType.QWEN_SUBSCRIPTION ||
    isAvailable(`${id}/${endpointModelId}`);
  const providerAt = (matchesEndpoint: (baseUrl: string) => boolean) =>
    candidates.find(
      ([id, provider]) =>
        typeof provider['baseUrl'] === 'string' &&
        matchesEndpoint(provider['baseUrl']) &&
        isProviderAvailable(id),
    );
  if (!recorded.authType) {
    const atAddress = endpoint
      ? (providerAt(exactEndpoint) ?? providerAt(equivalentEndpoint))
      : undefined;
    const match =
      atAddress ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!match && protocol && candidates.length > 1) {
      // The kernel reads QWEN_MODEL before the model name in settings.
      const startupModel = process.env['QWEN_MODEL'] || configuredModel;
      if (
        candidates.some(
          ([id]) =>
            `${id}/${modelId}` === startupModel && isProviderAvailable(id),
        )
      ) {
        return '';
      }
      const available = candidates
        .map(([id]) => `${id}/${modelId}`)
        .filter((key) => availableModelKeys?.has(key) ?? true);
      return (
        routes.find(
          ({ key, matchesLegacyApiKey }) =>
            matchesLegacyApiKey && available.includes(key),
        )?.key ??
        available[0] ??
        ''
      );
    }
    return match && `${match[0]}/${modelId}`;
  }

  const modelAt = (matchesEndpoint: (baseUrl: string) => boolean) => {
    const matching = routes.filter(
      ({ id, authType, baseUrl, key }) =>
        id === modelId &&
        authType === protocol &&
        matchesEndpoint(baseUrl) &&
        isAvailable(key),
    );
    return (matching.find((route) => route.matchesLegacyApiKey) ?? matching[0])
      ?.key;
  };
  if (endpoint) {
    for (const matchesEndpoint of [exactEndpoint, equivalentEndpoint]) {
      const registered = modelAt(matchesEndpoint);
      if (registered) return registered;
      const candidate = providerAt(matchesEndpoint);
      if (candidate) return `${candidate[0]}/${endpointModelId}`;
    }
  }
  const implicit = modelAt((baseUrl) => baseUrl === '');
  if (implicit) return implicit;

  const fallback = findRoutingProvider(
    protocol
      ? Object.fromEntries(candidates.filter(([id]) => isProviderAvailable(id)))
      : providers,
    selector,
  );
  return fallback && `${fallback.id}/${fallback.modelId}`;
}

export const FAST_PURPOSES = ['utility', 'session_title', 'summary'] as const;

/** compactionModel and fastModel -> providers.<id>.routing */
function addRouting(root: SettingsRoot, providers: SettingsRoot): void {
  for (const [key, purposes] of [
    ['compactionModel', ['compact']],
    ['fastModel', FAST_PURPOSES],
  ] as const) {
    const selector = root[key];
    if (!isNonEmptyString(selector)) continue;
    const match = findRoutingProvider(providers, selector);
    if (!match) continue;
    const provider = { ...(providers[match.id] as SettingsRoot) };
    const routing = isRecord(provider['routing']) ? provider['routing'] : {};
    provider['routing'] = {
      ...routing,
      ...Object.fromEntries(
        purposes
          .filter((purpose) => routing[purpose] === undefined)
          .map((purpose) => [purpose, match.modelId]),
      ),
    };
    providers[match.id] = provider;
  }
}

/** `providers` as the kernel sees them, with keys as `${VAR}` where they are. */
export function viewProviders(
  root: SettingsRoot,
  ids?: ProviderIds,
): SettingsRoot {
  const derived = deriveProviders(root, ids);
  const view: SettingsRoot = Object.fromEntries(
    derived.map(({ id, setting }) => [id, setting]),
  );
  const own = isRecord(root['providers']) ? root['providers'] : {};
  for (const [id, value] of Object.entries(own)) {
    if (!isSupplement(value)) {
      view[id] = value;
      continue;
    }
    const target = findSupplemented(id, value, derived);
    if (target && view[target.id] === target.setting) {
      view[target.id] = addSupplement(
        target.setting as unknown as SettingsRoot,
        value,
      );
    }
  }
  addRouting(root, view);
  return view;
}

/** Puts {@link viewProviders} into `root` and remembers the ids it used. */
export function addProviders(root: SettingsRoot, ids?: ProviderIds): boolean {
  const view = viewProviders(root, ids);
  if (ids) {
    const derived = deriveProviders(root, ids);
    // A route that is gone must not claim its id back from a new provider.
    ids.clear();
    for (const { route, id } of derived) ids.set(route, id);
  }
  if (
    Object.keys(view).length === 0 ||
    isDeepStrictEqual(view, root['providers'])
  ) {
    return false;
  }
  root['providers'] = view;
  return true;
}

const IMPLICIT_ALIBABA_IDS = ['alibaba', 'aliyun-bailian'];

/** A provider with the kernel's defaults filled in, to compare by meaning. */
export function canonicalProvider(id: string, value: unknown): unknown {
  // Drops undefined values and comments.
  const provider: unknown = JSON.parse(JSON.stringify(value ?? null));
  if (!isRecord(provider)) return provider;
  const { type, routing, ...rest } = provider;
  const models = (Array.isArray(rest['models']) ? rest['models'] : []).map(
    (entry: unknown) => {
      if (!isRecord(entry)) return entry;
      const { displayName, capabilities, ...model } = entry;
      return {
        ...model,
        ...(displayName !== undefined && displayName !== model['model']
          ? { displayName }
          : {}),
        ...(isRecord(capabilities) && Object.keys(capabilities).length === 0
          ? {}
          : capabilities !== undefined
            ? { capabilities }
            : {}),
      };
    },
  );
  const first: unknown = models[0];
  const model = rest['model'] ?? (isRecord(first) ? first['model'] : undefined);
  if (
    model !== undefined &&
    !models.some((entry) => isRecord(entry) && entry['model'] === model)
  ) {
    models.push({ model });
  }
  const modelId = (entry: unknown) =>
    isRecord(entry) ? String(entry['model']) : '';
  return {
    ...rest,
    protocol: rest['protocol'] ?? 'openai',
    authType: rest['authType'] ?? 'bearer',
    ...(type !== undefined &&
    (type !== 'openai-compatible' || IMPLICIT_ALIBABA_IDS.includes(id))
      ? { type }
      : {}),
    ...(isRecord(routing) && Object.keys(routing).length > 0
      ? { routing }
      : {}),
    ...(model !== undefined ? { model } : {}),
    models: models.sort((a, b) => (modelId(a) < modelId(b) ? -1 : 1)),
  };
}

export const sameProvider = (id: string, a: unknown, b: unknown): boolean =>
  isDeepStrictEqual(canonicalProvider(id, a), canonicalProvider(id, b));

/**
 * Drops whole providers that only repeat what the 0.28 keys declare. Earlier
 * versions copied them there, and the copies would hide later 0.28 edits.
 */
export function dropRepeatedProviders(root: SettingsRoot): boolean {
  const plain = toPlainJsonValue<SettingsRoot>(root);
  const own = plain['providers'];
  if (!isRecord(own)) return false;
  const derived = viewProviders({ ...plain, providers: {} });
  let changed = false;
  for (const [id, value] of Object.entries(own)) {
    if (hasOwn(derived, id) && sameProvider(id, value, derived[id])) {
      changed = deleteCommentJsonProperty(root, ['providers', id]) || changed;
    }
  }
  if (changed && Object.keys(root['providers'] as object).length === 0) {
    deleteCommentJsonProperty(root, ['providers']);
  }
  return changed;
}

/**
 * Resolves `${ENV_VAR}` apiKey placeholders in memory for consumers such as
 * `createPublicProviders` / `readUserProviders` that read raw user settings
 * without running `resolveEnvVarsInObject`. The write-back maps a resolved key
 * back to its variable, so it never reaches the disk.
 */
export function resolveProviderEnvApiKeysInMemory(
  target: Record<string | symbol, unknown>,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const providers = target['providers'];
  if (!isRecord(providers)) {
    return false;
  }
  const settingsEnv = isRecord(target['env']) ? target['env'] : {};
  let changed = false;
  for (const provider of Object.values(providers)) {
    if (!isRecord(provider) || typeof provider['apiKey'] !== 'string') {
      continue;
    }
    const resolved = resolveProviderEnvApiKey(
      provider['apiKey'],
      env,
      settingsEnv,
    );
    if (resolved !== undefined) {
      provider['apiKey'] = resolved;
      changed = true;
    }
  }
  return changed;
}
