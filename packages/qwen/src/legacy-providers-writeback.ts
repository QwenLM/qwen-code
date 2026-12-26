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
  setCommentJsonProperty,
} from '@qwen-code/resource';
import {
  canonicalProvider,
  DEFAULT_API_KEY_ENV_BY_PROTOCOL,
  deriveProviders,
  ENV_PLACEHOLDER_PATTERN,
  FAST_PURPOSES,
  findRoutingProvider,
  findSupplemented,
  isSupplement,
  parseLegacyModelEntry,
  providerRoute,
  sameProvider,
  toHarnessModelSetting,
  viewProviders,
  type DerivedProvider,
  type ProviderIds,
} from './legacy-providers.js';
import {
  DEFAULT_BASE_URL_BY_PROTOCOL,
  hasOwn,
  isNonEmptyString,
  isRecord,
  normalizeProtocol,
  resolveLegacyEntryRoute,
  type Protocol,
  type SettingsRoot,
} from './legacy-settings-keys.js';

type Env = Readonly<Record<string, string | undefined>>;

interface BucketEdits {
  readonly update: Map<number, SettingsRoot>;
  readonly remove: Set<number>;
  readonly add: SettingsRoot[];
}

export interface ProviderWrite {
  /** What the file should hold. */
  readonly root: SettingsRoot;
  /** How the arrays of `modelProviders` change, by position. */
  readonly edits: ReadonlyMap<string, BucketEdits>;
  readonly ids: ProviderIds;
}

const CUSTOM_KEY_PREFIX = 'QWEN_CUSTOM_API_KEY_';

/** Same as generateCustomEnvKey() in packages/core. */
export function customEnvKey(protocol: Protocol, baseUrl: string): string {
  const type = protocol === 'openai-responses' ? 'openai' : protocol;
  const segment = (value: string) =>
    value
      .toUpperCase()
      .split(/[^A-Z0-9]/)
      .filter(Boolean)
      .join('_');
  let end = baseUrl.length;
  while (baseUrl[end - 1] === '/') end -= 1;
  const suffix = createHash('sha256')
    .update(`${type}\0${baseUrl.slice(0, end)}`)
    .digest('hex')
    .slice(0, 12)
    .toUpperCase();
  const limit = 128 - '_AUXILIARY'.length - suffix.length - 1;
  const readable = `${CUSTOM_KEY_PREFIX}${segment(type)}_${segment(baseUrl)}`;
  return `${readable.slice(0, limit)}_${suffix}`;
}

function usesVariable(
  value: unknown,
  name: string,
  skip: ReadonlySet<unknown> = new Set(),
): boolean {
  if (typeof value === 'string') {
    return (
      // A reader ignores the spaces around a name.
      value.trim() === name ||
      new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`).test(value)
    );
  }
  if (typeof value !== 'object' || value === null || skip.has(value)) {
    return false;
  }
  return Object.values(value).some((entry) => usesVariable(entry, name, skip));
}

/** Whether an entry without `envKey`, other than `skip`, falls back to `name`. */
function isDefaultVariable(
  root: SettingsRoot,
  name: string,
  skip: ReadonlySet<unknown>,
): boolean {
  const buckets = isRecord(root['modelProviders'])
    ? root['modelProviders']
    : {};
  return Object.entries(buckets).some(
    ([bucketId, entries]) =>
      Array.isArray(entries) &&
      entries.some((entry: unknown) => {
        if (!isRecord(entry) || skip.has(entry)) return false;
        if (isNonEmptyString(entry['envKey'])) return false;
        const route = resolveLegacyEntryRoute(root, bucketId, entry);
        return (
          route !== undefined &&
          DEFAULT_API_KEY_ENV_BY_PROTOCOL[route.protocol] === `\${${name}}`
        );
      }),
  );
}

const variableIn = (apiKey: unknown): string | undefined =>
  typeof apiKey === 'string'
    ? ENV_PLACEHOLDER_PATTERN.exec(apiKey)?.[1]
    : undefined;

/** Applies `edits` in place, so other entries keep their comments. */
export function applyEntryEdits(
  root: SettingsRoot,
  edits: ProviderWrite['edits'],
  updateEntry: (entry: SettingsRoot, next: SettingsRoot) => void,
): void {
  for (const [bucketId, { update, remove, add }] of edits) {
    const buckets = root['modelProviders'];
    const entries =
      isRecord(buckets) && hasOwn(buckets, bucketId)
        ? buckets[bucketId]
        : undefined;
    if (!Array.isArray(entries)) {
      setCommentJsonProperty(root, ['modelProviders', bucketId], add);
      continue;
    }
    for (const [index, next] of update) {
      updateEntry(entries[index] as SettingsRoot, next);
    }
    for (const index of [...remove].sort((a, b) => b - a)) {
      entries.splice(index, 1);
    }
    entries.push(...structuredClone(add));
    if (entries.length === 0) {
      deleteCommentJsonProperty(root, ['modelProviders', bucketId]);
      if (Object.keys(buckets as object).length === 0) {
        deleteCommentJsonProperty(root, ['modelProviders']);
      }
    }
  }
}

const replaceEntry = (entry: SettingsRoot, next: SettingsRoot): void => {
  for (const key of Object.keys(entry)) delete entry[key];
  Object.assign(entry, next);
};

/** Sets or, for undefined, deletes a field of a nested object. */
function setNested(
  entry: SettingsRoot,
  parent: string,
  key: string,
  value: unknown,
): void {
  if (value === undefined) {
    deleteCommentJsonProperty(entry, [parent, key]);
    const container = entry[parent];
    if (isRecord(container) && Object.keys(container).length === 0) {
      delete entry[parent];
    }
  } else {
    setCommentJsonProperty(entry, [parent, key], value);
  }
}

/** Writes the model fields that 0.28 has too; the others stay as they are. */
function updateModelFields(entry: SettingsRoot, model: SettingsRoot): void {
  const current = toHarnessModelSetting(parseLegacyModelEntry(entry)!);
  const { displayName, contextWindow } = model;
  const name =
    isNonEmptyString(displayName) && displayName.trim() !== current.model
      ? displayName.trim()
      : undefined;
  if (name !== current.displayName) {
    if (name === undefined) delete entry['name'];
    else entry['name'] = name;
  }
  const size =
    typeof contextWindow === 'number' && contextWindow > 0
      ? contextWindow
      : undefined;
  if (size !== current.contextWindow) {
    setNested(entry, 'generationConfig', 'contextWindowSize', size);
  }
  const capabilities = isRecord(model['capabilities'])
    ? model['capabilities']
    : {};
  for (const key of ['vision', 'tools'] as const) {
    const value =
      typeof capabilities[key] === 'boolean' ? capabilities[key] : undefined;
    if (value !== current.capabilities?.[key]) {
      setNested(entry, 'capabilities', key, value);
    }
  }
}

/** The models 0.28 needs an entry for, or undefined if it cannot have one. */
function listModels(provider: SettingsRoot): SettingsRoot[] | undefined {
  const declared = provider['models'] ?? [];
  if (!Array.isArray(declared)) return undefined;
  const models: unknown[] = [...declared];
  const { model } = provider;
  if (
    isNonEmptyString(model) &&
    !models.some((entry) => isRecord(entry) && entry['model'] === model)
  ) {
    models.push({ model });
  }
  const valid = models.filter(
    (entry): entry is SettingsRoot =>
      isRecord(entry) &&
      isNonEmptyString(entry['model']) &&
      entry['model'] === entry['model'].trim(),
  );
  return valid.length > 0 &&
    valid.length === models.length &&
    new Set(valid.map((entry) => entry['model'])).size === valid.length
    ? valid
    : undefined;
}

/** The fields of `value` that differ from `base`, both canonical. */
function subtract(value: SettingsRoot, base: SettingsRoot): SettingsRoot {
  const rest: SettingsRoot = {};
  for (const [key, entry] of Object.entries(value)) {
    const other = hasOwn(base, key) ? base[key] : undefined;
    if (isDeepStrictEqual(entry, other)) continue;
    rest[key] =
      isRecord(entry) && isRecord(other) ? subtract(entry, other) : entry;
  }
  return rest;
}

/** What `derived` lacks of `provider`, as an entry without a key. */
function supplementFor(
  id: string,
  provider: SettingsRoot,
  derived: unknown,
): SettingsRoot | undefined {
  const value = canonicalProvider(id, provider) as SettingsRoot;
  const base = canonicalProvider(id, derived) as SettingsRoot;
  const { models: _models, apiKey: _apiKey, ...rest } = subtract(value, base);
  const baseModels = base['models'] as SettingsRoot[];
  const models = (value['models'] as SettingsRoot[]).flatMap((model) => {
    const known = baseModels.find((m) => m['model'] === model['model']) ?? {};
    const extra = subtract(model, { ...known, model: undefined });
    return Object.keys(extra).length > 1 ? [extra] : [];
  });
  const supplement = { ...rest, ...(models.length > 0 ? { models } : {}) };
  return Object.keys(supplement).length > 0
    ? {
        protocol: value['protocol'],
        baseUrl: value['baseUrl'],
        ...supplement,
      }
    : undefined;
}

/**
 * Turns the providers the kernel wants into `modelProviders`,
 * `providerProtocol`, `env`, `fastModel` and `compactionModel`. What 0.28
 * cannot express stays in `providers`: extra fields as a supplement, a provider
 * that would not read back the same as a whole. Returns undefined when there is
 * nothing to store.
 *
 * `root` is the file with its own `providers`; `before` and `after` are what
 * the kernel saw and wants, with keys resolved from the environment.
 * `envs` are the places whose variables win over the `env` block.
 * `selectionChanged` tells that the model or auth type changes, which a
 * provider that only `security.auth` declares would follow.
 */
export function storeProviders(
  root: SettingsRoot,
  before: SettingsRoot,
  after: SettingsRoot,
  ids: ProviderIds,
  envs: readonly Env[],
  selectionChanged: boolean,
): ProviderWrite | undefined {
  const derived = deriveProviders(root, ids);
  // Like `before`, with keys as `${VAR}` where the file has them.
  const stored = viewProviders(root, ids);
  const own = isRecord(root['providers']) ? root['providers'] : {};
  const isChanged = (id: string) => !isDeepStrictEqual(before[id], after[id]);
  const pending = new Set(
    [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (id) =>
        isChanged(id) ||
        // Only an earlier version leaves a whole provider that 0.28 may know.
        (hasOwn(own, id) &&
          !isSupplement(own[id]) &&
          !isAccountProvider(id) &&
          !derived.some((provider) => provider.id === id)),
    ),
  );
  if (selectionChanged) {
    for (const { id, bucketId } of derived) {
      if (
        bucketId === undefined &&
        hasOwn(after, id) &&
        (!hasOwn(own, id) || isSupplement(own[id]))
      ) {
        pending.add(id);
      }
    }
  }
  if (pending.size === 0) return undefined;

  const whole = new Set<string>();
  for (;;) {
    const attempt = new ProviderStore(
      { root, before, after, stored, derived, envs, isChanged },
      new Map(ids),
    );
    const expected = attempt.run(pending, whole);
    const view = viewProviders(attempt.root, attempt.ids);
    const failed = [...expected].filter(([id, provider]) => {
      const actual = view[id];
      if (!isRecord(provider) || !isRecord(actual)) {
        return !isDeepStrictEqual(provider, actual);
      }
      // `fastModel` may name a model of a provider that never asked for it.
      return !sameProvider(id, actual, {
        ...provider,
        routing: {
          ...(actual['routing'] as SettingsRoot | undefined),
          ...(provider['routing'] as SettingsRoot | undefined),
        },
      });
    });
    const known = pending.size + whole.size;
    const wrong = failed
      .map(([id]) => id)
      .filter((id) => pending.has(id) && !whole.has(id));
    for (const id of wrong) whole.add(id);
    if (wrong.length === 0) {
      // The edit changed how another provider reads, so store that one too.
      for (const [id] of failed) pending.add(id);
    }
    if (pending.size + whole.size === known) return attempt;
  }
}

/** The kernel reserves these ids; their stored key is only a placeholder. */
const isAccountProvider = (id: string): boolean =>
  id === 'qoder' || id === AuthType.QWEN_SUBSCRIPTION;

class ProviderStore implements ProviderWrite {
  readonly root: SettingsRoot;
  readonly edits = new Map<string, BucketEdits>();
  private readonly own: SettingsRoot;

  constructor(
    private readonly input: {
      readonly root: SettingsRoot;
      readonly before: SettingsRoot;
      readonly after: SettingsRoot;
      readonly stored: SettingsRoot;
      readonly derived: readonly DerivedProvider[];
      readonly envs: readonly Env[];
      isChanged(id: string): boolean;
    },
    readonly ids: ProviderIds,
  ) {
    this.root = structuredClone(input.root);
    this.own = isRecord(this.root['providers']) ? this.root['providers'] : {};
    this.root['providers'] = this.own;
  }

  /** Returns every provider that `root` should now read back as. */
  run(
    pending: ReadonlySet<string>,
    whole: ReadonlySet<string>,
  ): Map<string, unknown> {
    const { after, stored, derived } = this.input;
    const expected = new Map<string, unknown>(
      Object.keys(after).map((id) => [id, stored[id]]),
    );
    const written = new Map<string, SettingsRoot>();
    for (const id of pending) {
      const prior = derived.find((provider) => provider.id === id);
      this.removeOwn(id, prior);
      const provider = after[id];
      if (provider === undefined) {
        this.removeEntries(prior);
        expected.set(id, undefined);
        continue;
      }
      const next = whole.has(id)
        ? undefined
        : this.storeEntries(id, provider, prior);
      if (next) written.set(id, next);
      else {
        this.own[id] = this.keepWhole(id, provider);
        if (isRecord(provider) && provider['apiKey'] === '') {
          this.dropClearedKey(id);
        }
      }
      expected.set(id, next ?? this.own[id]);
    }

    applyEntryEdits(this.root, this.edits, replaceEntry);
    this.dropUnusedProtocols();
    for (const id of pending) {
      const provider = written.get(id);
      if (provider || after[id] === undefined) {
        this.storeRouting(id, provider);
      }
    }
    const view = viewProviders({ ...this.root, providers: {} }, this.ids);
    const current = deriveProviders(this.root, this.ids);
    for (const [id, provider] of written) {
      const supplement = view[id]
        ? supplementFor(id, provider, view[id])
        : undefined;
      if (!supplement) continue;
      const envKey = variableIn(provider['apiKey']);
      const isShared =
        current.filter(
          ({ setting }) =>
            setting.protocol === supplement['protocol'] &&
            setting.baseUrl === supplement['baseUrl'],
        ).length > 1;
      // Only the key tells such providers apart once a restart renumbers them.
      this.own[id] =
        isShared && envKey !== undefined
          ? { ...supplement, envKey }
          : supplement;
    }
    if (Object.keys(this.own).length === 0) delete this.root['providers'];
    for (const id of pending) this.dropUnusedVariable(id);
    return expected;
  }

  private removeOwn(id: string, prior: DerivedProvider | undefined): void {
    for (const [key, value] of Object.entries(this.own)) {
      if (
        isSupplement(value)
          ? prior && findSupplemented(key, value, this.input.derived) === prior
          : key === id
      ) {
        delete this.own[key];
      }
    }
  }

  private editsFor(bucketId: string): BucketEdits {
    let edits = this.edits.get(bucketId);
    if (!edits) {
      edits = { update: new Map(), remove: new Set(), add: [] };
      this.edits.set(bucketId, edits);
    }
    return edits;
  }

  private entriesOf(bucketId: string): unknown {
    const buckets = this.root['modelProviders'];
    return isRecord(buckets) && hasOwn(buckets, bucketId)
      ? buckets[bucketId]
      : undefined;
  }

  private removeEntries(prior: DerivedProvider | undefined): void {
    if (!prior) return;
    if (prior.bucketId === undefined) {
      deleteCommentJsonProperty(this.root, ['security', 'auth', 'apiKey']);
      deleteCommentJsonProperty(this.root, ['security', 'auth', 'baseUrl']);
      return;
    }
    const { remove } = this.editsFor(prior.bucketId);
    for (const index of prior.indices) remove.add(index);
  }

  /** Returns the provider with its key as `${VAR}`, or undefined. */
  private storeEntries(
    id: string,
    provider: unknown,
    prior: DerivedProvider | undefined,
  ): SettingsRoot | undefined {
    if (!isRecord(provider) || isAccountProvider(id)) return undefined;
    const protocol = normalizeProtocol(provider['protocol'] ?? 'openai');
    const models = listModels(provider);
    if (!protocol || !models || !isNonEmptyString(provider['baseUrl'])) {
      return undefined;
    }
    const baseUrl = provider['baseUrl'].trim();

    const bucketId = prior?.bucketId ?? id;
    const indices = prior?.indices ?? [];
    const entries = this.entriesOf(bucketId) ?? [];
    if (!Array.isArray(entries)) return undefined;
    const base = protocol === 'openai-responses' ? 'openai' : protocol;
    const oldProtocol = resolveLegacyEntryRoute(
      this.root,
      bucketId,
      {},
    )?.protocol;
    // `wireApi` chooses between the two OpenAI protocols.
    const fits =
      oldProtocol === protocol ||
      (base === 'openai' &&
        (oldProtocol === 'openai' || oldProtocol === 'openai-responses'));
    // Entries that stay would change their protocol along.
    if (!fits && entries.length > indices.length) return undefined;

    const apiKey = this.storeKey(id, provider, prior, protocol, baseUrl);
    if (!apiKey) return undefined;
    const variable = variableIn(apiKey);
    if (variable === undefined && apiKey !== prior?.setting.apiKey) {
      return undefined;
    }
    if (!fits) {
      setCommentJsonProperty(this.root, ['providerProtocol', bucketId], base);
    }
    const wire =
      protocol === (fits ? oldProtocol : base)
        ? {}
        : {
            wireApi:
              protocol === 'openai-responses'
                ? 'responses'
                : 'chat-completions',
          };

    const edits = this.editsFor(bucketId);
    const seen = new Set<unknown>();
    for (const index of indices) {
      const entry = structuredClone(entries[index] as SettingsRoot);
      const modelId = parseLegacyModelEntry(entry)!.id;
      const model = models.find((m) => m['model'] === modelId);
      if (!model) {
        edits.remove.add(index);
        continue;
      }
      if (baseUrl !== prior!.setting.baseUrl) entry['baseUrl'] = baseUrl;
      if (apiKey !== prior!.setting.apiKey) entry['envKey'] = variable;
      if (protocol !== prior!.setting.protocol) {
        delete entry['wireApi'];
        Object.assign(entry, wire);
      }
      if (!seen.has(modelId)) updateModelFields(entry, model);
      seen.add(modelId);
      if (!isDeepStrictEqual(entry, entries[index])) {
        edits.update.set(index, entry);
      }
    }
    for (const model of models) {
      if (seen.has(model['model'])) continue;
      const entry: SettingsRoot = {
        id: model['model'],
        baseUrl,
        ...(variable !== undefined ? { envKey: variable } : {}),
        ...wire,
      };
      updateModelFields(entry, model);
      edits.add.push(entry);
    }
    this.ids.set(providerRoute(bucketId, protocol, baseUrl, apiKey), id);
    return { ...provider, protocol, baseUrl, apiKey };
  }

  /** A provider 0.28 cannot have; only its key moves to `env`. */
  private keepWhole(id: string, provider: unknown): unknown {
    const own = this.input.root['providers'];
    if (!this.input.isChanged(id) && isRecord(own) && hasOwn(own, id)) {
      return own[id];
    }
    if (!isRecord(provider) || isAccountProvider(id)) return provider;
    const { baseUrl } = provider;
    const apiKey = this.storeKey(
      id,
      provider,
      undefined,
      normalizeProtocol(provider['protocol']) ?? 'openai',
      isNonEmptyString(baseUrl) ? baseUrl : id,
    );
    return apiKey === undefined ? provider : { ...provider, apiKey };
  }

  /**
   * The key as the file may hold it. A key the kernel only resolved from the
   * environment goes back to its variable; a new one gets a variable in `env`.
   */
  private storeKey(
    id: string,
    provider: SettingsRoot,
    prior: DerivedProvider | undefined,
    protocol: Protocol,
    baseUrl: string,
  ): string | undefined {
    const { before, stored, envs } = this.input;
    let apiKey = provider['apiKey'];
    const old = isRecord(stored[id]) ? stored[id]['apiKey'] : undefined;
    const shown = isRecord(before[id]) ? before[id]['apiKey'] : undefined;
    if (apiKey === shown) apiKey = old;
    if (!isNonEmptyString(apiKey)) return apiKey === '' ? '' : undefined;
    const reference = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(apiKey);
    if (reference) return `\${${reference[1]}}`;
    // A reference, or text around one, which only the kernel resolves.
    if (apiKey.includes('${')) return apiKey;
    // 0.28 reads `security.auth.apiKey` for entries without a variable.
    if (prior?.bucketId !== undefined && apiKey === prior.setting.apiKey) {
      return apiKey;
    }

    const variables = isRecord(this.root['env']) ? this.root['env'] : {};
    const values = (name: string) =>
      [
        hasOwn(variables, name) ? variables[name] : undefined,
        ...envs.map((env) => env[name]),
      ].filter((value) => value !== undefined);
    const current = variableIn(old);
    // The environment wins over the `env` block, so a new value there would
    // have no effect, after a restart either.
    const canReuse =
      current !== undefined &&
      hasOwn(variables, current) &&
      envs.every((env) => env[current] === undefined) &&
      !this.isUsed(current, this.entriesFor(id));
    let name = current;
    if (!canReuse || name === undefined) {
      const generated = customEnvKey(protocol, baseUrl.trim());
      name = generated;
      for (
        let suffix = 2;
        values(name).some((value) => value !== apiKey);
        suffix += 1
      ) {
        name = `${generated}_${suffix}`;
      }
    }
    this.setVariable(name, apiKey);
    return `\${${name}}`;
  }

  private setVariable(name: string, value: string | undefined): void {
    if (value === undefined) {
      deleteCommentJsonProperty(this.root, ['env', name]);
    } else {
      setCommentJsonProperty(this.root, ['env', name], value);
    }
  }

  /** The 0.28 entries of a provider, which may be edited but still exist. */
  private entriesFor(id: string): ReadonlySet<unknown> {
    const prior = this.input.derived.find((provider) => provider.id === id);
    const entries = prior?.bucketId && this.entriesOf(prior.bucketId);
    return new Set(
      Array.isArray(entries)
        ? prior!.indices.map((index) => entries[index] as unknown)
        : [],
    );
  }

  /** Whether the file uses a variable of its `env` block outside of `skip`. */
  private isUsed(name: string, skip: ReadonlySet<unknown>): boolean {
    const { env } = this.root;
    const others = isRecord(env) ? { ...env, [name]: undefined } : undefined;
    return (
      usesVariable({ ...this.root, env: others }, name, skip) ||
      isDefaultVariable(this.root, name, skip)
    );
  }

  private storedVariable(id: string): string | undefined {
    const old = this.input.stored[id];
    return isRecord(old) ? variableIn(old['apiKey']) : undefined;
  }

  /** Only variables of the custom provider flow are ours to remove. */
  private dropUnusedVariable(id: string): void {
    const name = this.storedVariable(id);
    if (name?.startsWith(CUSTOM_KEY_PREFIX) && !this.isUsed(name, new Set())) {
      this.setVariable(name, undefined);
    }
  }

  /** 0.28 keeps the entries of a provider without a key, but not the key. */
  private dropClearedKey(id: string): void {
    const name = this.storedVariable(id);
    if (name !== undefined && !this.isUsed(name, this.entriesFor(id))) {
      this.setVariable(name, undefined);
    }
  }

  private dropUnusedProtocols(): void {
    for (const bucketId of this.edits.keys()) {
      if (this.entriesOf(bucketId) === undefined) {
        deleteCommentJsonProperty(this.root, ['providerProtocol', bucketId]);
      }
    }
    const protocols = this.root['providerProtocol'];
    if (isRecord(protocols) && Object.keys(protocols).length === 0) {
      delete this.root['providerProtocol'];
    }
  }

  /** Moves routing to `fastModel` and `compactionModel`, one of each. */
  private storeRouting(id: string, provider: SettingsRoot | undefined): void {
    const { stored } = this.input;
    const models = provider ? listModels(provider)! : [];
    const old = isRecord(stored[id]) ? stored[id]['routing'] : undefined;
    const previous = isRecord(old) ? old : {};
    let routing: SettingsRoot = {};
    if (provider) {
      // Signing in again replaces the provider without naming its routing.
      routing = isRecord(provider['routing'])
        ? provider['routing']
        : Object.fromEntries(
            Object.entries(previous).filter(([, model]) =>
              models.some((entry) => entry['model'] === model),
            ),
          );
      provider['routing'] = routing;
    }

    for (const [key, purposes] of [
      ['fastModel', FAST_PURPOSES],
      ['compactionModel', ['compact']],
    ] as const) {
      const selector = this.root[key];
      const isSet = isNonEmptyString(selector);
      const owner = isSet ? findRoutingProvider(stored, selector) : undefined;
      const [model] = purposes.map((purpose) => routing[purpose]);
      const isExpressible =
        models.some((entry) => entry['model'] === model) &&
        purposes.every((purpose) => routing[purpose] === model);
      const isSame = purposes.every(
        (purpose) => routing[purpose] === previous[purpose],
      );
      let next: unknown;
      if (isSame && owner?.id === id) next = owner.modelId;
      else if (isExpressible && (!isSet || owner?.id === id)) next = model;
      else if (owner?.id === id) {
        delete this.root[key];
        continue;
      }
      if (next === undefined || !provider) {
        if (!provider && owner?.id === id) delete this.root[key];
        continue;
      }
      const view = viewProviders({ ...this.root, providers: {} }, this.ids);
      const current = isSet ? findRoutingProvider(view, selector) : undefined;
      const protocol = provider['protocol'] as Protocol;
      const { baseUrl } = provider;
      const endpoint = isSet ? selector.split('\0')[1] : undefined;
      if (
        current?.id === id &&
        current.modelId === next &&
        (!endpoint || endpoint === baseUrl)
      ) {
        continue;
      }
      this.root[key] =
        baseUrl === DEFAULT_BASE_URL_BY_PROTOCOL[protocol]
          ? `${protocol}:${String(next)}`
          : `${protocol}:${String(next)}\0${String(baseUrl)}`;
    }
  }
}
