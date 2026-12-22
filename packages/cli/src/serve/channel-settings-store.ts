/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ChannelConfigFieldDescriptor } from '@qwen-code/channel-base';
import {
  CHANNEL_OUTPUT_MODE_FIELD,
  parseChannelOutputMode,
} from '@qwen-code/channel-base/output-mode';
import {
  getPlugin,
  UNSAFE_OBJECT_KEYS,
} from '@qwen-code/serve/support/commands/channel/channel-registry.js';
import {
  effectiveSessionScope,
  multiSessionCompatibilityError,
  parseMessageRoutingConfig,
  parseSessionRotationConfig,
} from '@qwen-code/serve/support/commands/channel/config-utils.js';
import {
  loadSettings,
  saveSettings,
  type SettingsFile,
} from '@qwen-code/settings/config/settings.js';

export type ChannelSecretUpdate =
  | { operation: 'preserve' }
  | { operation: 'replace'; value: string }
  | { operation: 'clear' };

export interface ChannelSettingsSnapshot {
  revision: string;
  channels: Record<string, Record<string, unknown>>;
  startupNames: string[];
}

export interface ChannelSettingsMutationOptions {
  expectedRevision: string;
}

export interface ChannelSettingsUpsertOptions
  extends ChannelSettingsMutationOptions {
  config: Record<string, unknown> & { type: string };
  secrets?: Record<string, ChannelSecretUpdate>;
}

export class ChannelSettingsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ChannelSettingsError';
  }
}

function revisionOf(
  channels: unknown,
  startupNames: readonly string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ channels, startupNames }))
    .digest('hex');
}

function applySecretUpdate(
  current: unknown,
  update: ChannelSecretUpdate,
): unknown {
  validateSecretUpdate(update);
  if (update.operation === 'preserve') return current;
  if (update.operation === 'clear') return undefined;
  if (typeof update.value !== 'string' || update.value.length === 0) {
    throw invalidSecret('Secret replacements must be non-empty strings.');
  }
  return update.value;
}

function invalidSecret(message: string): ChannelSettingsError {
  return new ChannelSettingsError('channel_settings_invalid_secret', message);
}

function invalidConfig(message: string): ChannelSettingsError {
  return new ChannelSettingsError('channel_settings_invalid_config', message);
}

function assertSafeChannelName(name: string): void {
  if (UNSAFE_OBJECT_KEYS.has(name)) {
    throw new ChannelSettingsError(
      'channel_settings_invalid_name',
      `Channel name ${JSON.stringify(name)} is not allowed.`,
    );
  }
}

function assertUpsertChannelName(name: string): void {
  assertSafeChannelName(name);
  if (isAllStartupName(name)) {
    throw new ChannelSettingsError(
      'channel_settings_invalid_name',
      `Channel name ${JSON.stringify(name)} is reserved for startup selection.`,
    );
  }
}

function isAllStartupName(name: string): boolean {
  return name.trim() === 'all';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEnvironmentReference(value: string): boolean {
  return /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function assertStringRecord(
  key: string,
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): void {
  if (!isRecord(value)) {
    throw invalidConfig(`Channel field "${key}" must be an object.`);
  }
  for (const [nestedKey, nestedValue] of Object.entries(value)) {
    if (!allowedKeys.has(nestedKey) || typeof nestedValue !== 'string') {
      throw invalidConfig(`Channel field "${key}.${nestedKey}" is invalid.`);
    }
  }
}

function assertSharedField(
  key: string,
  value: unknown,
  previous?: unknown,
  channelType?: unknown,
): boolean {
  if (key === 'messageRoutes' || key === 'defaultMessageRoute') {
    return true;
  }
  if (key === 'multiSession') {
    if (typeof value !== 'boolean') {
      throw invalidConfig(`Channel field "${key}" must be a boolean.`);
    }
    return true;
  }
  if (key === 'sessionRotation') {
    try {
      parseSessionRotationConfig('settings', value);
    } catch (error) {
      throw invalidConfig(
        error instanceof Error ? error.message : String(error),
      );
    }
    return true;
  }
  if (key === 'groupSenderPolicy' || key === 'allowedGroupUsers') {
    throw invalidConfig(
      `Channel field "${key}" moved to groups["*"].${key === 'groupSenderPolicy' ? 'senders' : 'allowedUsers'}.`,
    );
  }
  const enumValues: Record<string, ReadonlySet<string>> = {
    privatePolicy: new Set(['disabled', 'allowlist', 'pairing', 'open']),
    senderPolicy: new Set(['allowlist', 'pairing', 'open']),
    dmPolicy: new Set(['open', 'disabled']),
    groupPolicy: new Set(['disabled', 'allowlist', 'pairing', 'open']),
    sessionScope: new Set(['user', 'thread', 'chat_thread', 'single']),
    dispatchMode: new Set(['steer', 'followup', 'collect', 'inject']),
  };
  if (Object.hasOwn(enumValues, key)) {
    if (typeof value !== 'string' || !enumValues[key]!.has(value)) {
      throw invalidConfig(`Channel field "${key}" has an invalid value.`);
    }
    return true;
  }
  if (['model', 'cwd', 'approvalMode', 'instructions'].includes(key)) {
    if (typeof value !== 'string') {
      throw invalidConfig(`Channel field "${key}" must be a string.`);
    }
    return true;
  }
  if (key === 'allowedUsers' || key === 'operators') {
    if (
      !Array.isArray(value) ||
      value.some((item) => typeof item !== 'string')
    ) {
      throw invalidConfig(`Channel field "${key}" must be a string array.`);
    }
    return true;
  }
  if (key === 'groups') {
    if (!isRecord(value)) {
      if (
        containsUnsafeObjectKey(value) ||
        !isDeepStrictEqual(previous, value)
      ) {
        throw invalidConfig(`Channel field "${key}" must be an object.`);
      }
      return true;
    }
    const previousGroups = isRecord(previous) ? previous : {};
    for (const [groupId, groupConfig] of Object.entries(value)) {
      if (UNSAFE_OBJECT_KEYS.has(groupId) || !isRecord(groupConfig)) {
        throw invalidConfig(`Channel field "${key}.${groupId}" is invalid.`);
      }
      let previousGroup = isRecord(previousGroups[groupId])
        ? previousGroups[groupId]
        : undefined;
      // Only the GitHub and GitLab adapters fold group-key case
      // (normalizeGroupId); the other platforms treat case-variant keys as
      // distinct groups, so the fallback must not borrow tolerance across them.
      const foldsGroupKeyCase =
        channelType === 'github' || channelType === 'gitlab';
      if (previousGroup === undefined && foldsGroupKeyCase) {
        // A repository-only editor normalizes group-key case on save, so the
        // entry may arrive under a different spelling than it was stored.
        // Follow it across the case rewrite so the unchanged-value tolerance
        // below is not lost, mirroring GroupGate's exact-then-normalized
        // lookup. The exact spelling above always wins.
        const normalizedId = groupId.toLowerCase();
        for (const [storedId, storedConfig] of Object.entries(previousGroups)) {
          if (
            storedId.toLowerCase() === normalizedId &&
            isRecord(storedConfig)
          ) {
            previousGroup = storedConfig;
            break;
          }
        }
      }
      const previousGroupRecord = previousGroup ?? {};
      for (const [nestedKey, nestedValue] of Object.entries(groupConfig)) {
        const known = [
          'requireMention',
          'dispatchMode',
          'groupHistoryLimit',
          'senders',
          'allowedUsers',
        ].includes(nestedKey);
        const valid =
          (nestedKey === 'requireMention' &&
            typeof nestedValue === 'boolean') ||
          (nestedKey === 'dispatchMode' &&
            typeof nestedValue === 'string' &&
            ['collect', 'steer', 'followup', 'inject'].includes(nestedValue)) ||
          (nestedKey === 'groupHistoryLimit' &&
            typeof nestedValue === 'number' &&
            Number.isFinite(nestedValue)) ||
          (nestedKey === 'senders' &&
            typeof nestedValue === 'string' &&
            ['open', 'allowlist'].includes(nestedValue)) ||
          (nestedKey === 'allowedUsers' &&
            Array.isArray(nestedValue) &&
            nestedValue.every((item) => typeof item === 'string'));
        if (
          known &&
          !valid &&
          !(
            nestedKey !== 'senders' &&
            Object.hasOwn(previousGroupRecord, nestedKey) &&
            isDeepStrictEqual(previousGroupRecord[nestedKey], nestedValue) &&
            !containsUnsafeObjectKey(nestedValue)
          )
        ) {
          throw invalidConfig(
            `Channel field "${key}.${groupId}.${nestedKey}" is invalid.`,
          );
        }
        if (!known) {
          assertPreservedUnknownField(
            `${key}.${groupId}`,
            nestedKey,
            nestedValue,
            previousGroupRecord,
          );
        }
      }
    }
    return true;
  }
  if (key === 'groupHistoryLimit') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw invalidConfig(`Channel field "${key}" must be a number.`);
    }
    return true;
  }
  if (key === 'identity') {
    assertStringRecord(
      key,
      value,
      new Set(['id', 'displayName', 'description']),
    );
    return true;
  }
  if (key === 'memoryScope') {
    if (!isRecord(value)) {
      throw invalidConfig(`Channel field "${key}" must be an object.`);
    }
    for (const [nestedKey, nestedValue] of Object.entries(value)) {
      const valid =
        (nestedKey === 'namespace' && typeof nestedValue === 'string') ||
        (nestedKey === 'mode' && nestedValue === 'metadata-only');
      if (!valid) {
        throw invalidConfig(`Channel field "${key}.${nestedKey}" is invalid.`);
      }
    }
    return true;
  }
  return false;
}

function containsUnsafeObjectKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsUnsafeObjectKey(item));
  }
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, nested]) =>
      UNSAFE_OBJECT_KEYS.has(key) || containsUnsafeObjectKey(nested),
  );
}

function assertDescriptorValue(
  field: ChannelConfigFieldDescriptor,
  value: unknown,
  path = field.key,
  previous?: unknown,
): void {
  if (field.kind === 'object') {
    // The web editor cannot edit object fields and re-sends the stored value
    // verbatim on every save; an unchanged stored object keeps its values even
    // if a newer rule would reject them. Reserved keys stay rejected.
    if (isDeepStrictEqual(previous, value) && !containsUnsafeObjectKey(value)) {
      return;
    }
    if (!isRecord(value)) {
      throw invalidConfig(`Channel field "${path}" has an invalid value.`);
    }
    const previousRecord = isRecord(previous) ? previous : {};
    const properties = new Map(
      field.properties.map((property) => [property.key, property]),
    );
    for (const [key, nestedValue] of Object.entries(value)) {
      const property = properties.get(key);
      if (!property) {
        assertPreservedUnknownField(path, key, nestedValue, previousRecord);
        continue;
      }
      assertDescriptorValue(
        property,
        nestedValue,
        `${path}.${key}`,
        Object.hasOwn(previousRecord, key) ? previousRecord[key] : undefined,
      );
    }
    assertRequiredFields(field.properties, value, path);
    return;
  }
  const invalidEnvironment =
    typeof value === 'string' &&
    isEnvironmentReference(value) &&
    !field.envResolvable;
  if (invalidEnvironment) {
    throw invalidConfig(
      `Channel field "${path}" does not support environment references.`,
    );
  }
  const valid =
    ((field.kind === 'string' || field.kind === 'secret') &&
      typeof value === 'string' &&
      value.length > 0) ||
    (field.kind === 'boolean' && typeof value === 'boolean') ||
    (field.kind === 'number' &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      (((field.exclusiveMinimum === undefined ||
        value > field.exclusiveMinimum) &&
        (field.minimum === undefined || value >= field.minimum) &&
        (field.maximum === undefined || value <= field.maximum)) ||
        // A newly declared bound must not strand an unrelated edit: the editor
        // re-sends the stored number verbatim, and the runtime already tolerates
        // it (a non-positive poll interval falls back to the default). Only the
        // range is forgiven — a wrong type is still rejected, unchanged or not.
        isDeepStrictEqual(previous, value))) ||
    (field.kind === 'enum' &&
      typeof value === 'string' &&
      (field.options?.some((option) => option.value === value) === true ||
        // Same forgiveness as the number branch above: a channel that narrows
        // its own option list must not strand an unrelated edit. The editor
        // re-sends the stored value verbatim and the runtime already tolerates
        // it. Only the option set is forgiven — a non-string still fails.
        isDeepStrictEqual(previous, value))) ||
    (field.kind === 'string-list' &&
      Array.isArray(value) &&
      value.every((item) => typeof item === 'string')) ||
    (field.kind === 'record' &&
      isRecord(value) &&
      Object.values(value).every((v) => typeof v === 'string') &&
      !containsUnsafeObjectKey(value));
  if (!valid) {
    throw invalidConfig(`Channel field "${path}" has an invalid value.`);
  }
}

function assertRequiredFields(
  fields: ReadonlyArray<Pick<ChannelConfigFieldDescriptor, 'key' | 'required'>>,
  values: Record<string, unknown>,
  path?: string,
): void {
  for (const field of fields) {
    if (!field.required) continue;
    const value = Object.hasOwn(values, field.key)
      ? values[field.key]
      : undefined;
    if (value === undefined || value === null || value === '') {
      const fieldPath = path ? `${path}.${field.key}` : field.key;
      throw invalidConfig(`Channel field "${fieldPath}" is required.`);
    }
  }
}

function assertPreservedUnknownField(
  path: string | undefined,
  key: string,
  value: unknown,
  previous: Record<string, unknown>,
): void {
  const fieldPath = path ? `${path}.${key}` : key;
  if (UNSAFE_OBJECT_KEYS.has(key)) {
    throw invalidConfig(`Channel field "${fieldPath}" is not manageable.`);
  }
  if (containsUnsafeObjectKey(value)) {
    throw invalidConfig(
      `Channel field "${fieldPath}" cannot use a reserved key.`,
    );
  }
  if (Object.hasOwn(previous, key) && isDeepStrictEqual(previous[key], value)) {
    return;
  }
  throw invalidConfig(`Channel field "${fieldPath}" is not manageable.`);
}

function assertManagedConfig(
  config: Record<string, unknown>,
  previous: Record<string, unknown>,
  fields: readonly ChannelConfigFieldDescriptor[],
): void {
  const descriptorFields = new Map(fields.map((field) => [field.key, field]));
  for (const [key, value] of Object.entries(config)) {
    if (key === 'type') continue;
    const field = descriptorFields.get(key);
    if (field) {
      assertDescriptorValue(
        field,
        value,
        field.key,
        Object.hasOwn(previous, key) ? previous[key] : undefined,
      );
      continue;
    }
    if (
      assertSharedField(
        key,
        value,
        Object.hasOwn(previous, key) ? previous[key] : undefined,
        config['type'],
      )
    ) {
      continue;
    }
    assertPreservedUnknownField(undefined, key, value, previous);
  }
  assertRequiredFields(fields, config);
}

function validateSecretUpdate(
  update: unknown,
): asserts update is ChannelSecretUpdate {
  if (!isRecord(update)) {
    throw invalidSecret('Secret updates must be objects.');
  }
  const operation = update['operation'];
  const keys = Object.keys(update).sort();
  const valid =
    ((operation === 'preserve' || operation === 'clear') &&
      keys.length === 1 &&
      keys[0] === 'operation') ||
    (operation === 'replace' &&
      keys.length === 2 &&
      keys[0] === 'operation' &&
      keys[1] === 'value' &&
      typeof update['value'] === 'string' &&
      update['value'].length > 0);
  if (!valid) {
    throw invalidSecret('Secret updates contain an invalid operation.');
  }
}

export function assertValidChannelSecretUpdates(
  updates: unknown,
): asserts updates is Record<string, ChannelSecretUpdate> {
  if (!isRecord(updates)) {
    throw invalidSecret('Secret updates must be objects.');
  }
  for (const [key, update] of Object.entries(updates)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      throw invalidSecret(`Secret update ${JSON.stringify(key)} is invalid.`);
    }
    validateSecretUpdate(update);
  }
}

/**
 * Resolve the settings scope that owns channel configs for a workspace.
 *
 * When the workspace directory is the user's home directory, the settings
 * loader disables the workspace scope and attributes the shared settings file
 * to the user scope. Reads and writes must resolve the same scope: otherwise a
 * redirected `QWEN_HOME` makes reads come from the user file while writes land
 * in `<workspace>/.qwen/settings.json`, a file no scope reads.
 */
function channelSettingsScope(workspaceCwd: string): SettingsFile {
  const loaded = loadSettings(workspaceCwd, { skipLoadEnvironment: true });
  return loaded.workspaceSettingsActive ? loaded.workspace : loaded.user;
}

function channelRecordMap(
  value: unknown,
): Record<string, Record<string, unknown>> {
  const rawChannels = isRecord(value) ? value : {};
  const channels: Record<string, Record<string, unknown>> = {};
  for (const [name, config] of Object.entries(rawChannels)) {
    // A settings file keeps these keys as own keys through JSON.parse, and
    // assigning them here would set this map's prototype (`__proto__`) or list
    // a planted channel the read view never validated and hash it into the
    // revision (`constructor`/`prototype`). The write path already rejects
    // these names, so the read side skips the same set.
    if (UNSAFE_OBJECT_KEYS.has(name)) continue;
    if (isRecord(config)) channels[name] = config;
  }
  return channels;
}

function snapshotFrom(values: {
  channels: Record<string, Record<string, unknown>>;
  startupNames: string[];
}): ChannelSettingsSnapshot {
  return {
    revision: revisionOf(values.channels, values.startupNames),
    channels: { ...values.channels },
    startupNames: [...values.startupNames],
  };
}

function workspaceValues(workspaceCwd: string): {
  channels: Record<string, Record<string, unknown>>;
  storedChannels: Record<string, Record<string, unknown>>;
  startupNames: string[];
} {
  const scope = channelSettingsScope(workspaceCwd);
  const settings = scope.settings;
  const startupNames = Array.isArray(settings.serve?.channels)
    ? settings.serve.channels.filter(
        (name): name is string => typeof name === 'string',
      )
    : [];
  return {
    channels: channelRecordMap(settings.channels),
    // A save replaces the whole `channels` subtree, so the write set has to be
    // built from the stored form. `settings` is env-resolved: deriving the
    // write set from it rewrites every untouched channel's `$VAR` reference as
    // the resolved literal, materializing secrets in plaintext on disk.
    storedChannels: channelRecordMap(scope.originalSettings.channels),
    startupNames,
  };
}

export class WorkspaceChannelSettingsStore {
  constructor(private readonly workspaceCwd: string) {}

  snapshot(): ChannelSettingsSnapshot {
    return snapshotFrom(workspaceValues(this.workspaceCwd));
  }

  async upsert(
    name: string,
    options: ChannelSettingsUpsertOptions,
  ): Promise<ChannelSettingsSnapshot> {
    assertUpsertChannelName(name);
    const secretUpdates: unknown =
      options.secrets === undefined ? {} : options.secrets;
    assertValidChannelSecretUpdates(secretUpdates);
    const plugin = await getPlugin(options.config.type);
    if (!plugin?.management) {
      throw new ChannelSettingsError(
        'channel_settings_unmanageable',
        `Channel type "${options.config.type}" does not provide safe management metadata.`,
      );
    }
    const secretKeys = new Set(
      plugin.management.fields
        .filter((field) => field.kind === 'secret')
        .map((field) => field.key),
    );
    // Restoring a stored `$VAR` reference is only legal on a descriptor that
    // declares `envResolvable`: `assertDescriptorValue` rejects a bare reference
    // on any other field, and the restore below runs after that check, so
    // restoring one would persist a value the daemon refuses to read back.
    const envResolvableKeys = new Set(
      plugin.management.fields
        .filter((field) => field.envResolvable)
        .map((field) => field.key),
    );
    for (const key of Object.keys(secretUpdates)) {
      if (!secretKeys.has(key)) {
        throw invalidSecret(
          `Channel type "${options.config.type}" does not declare "${key}" as a secret.`,
        );
      }
    }
    for (const key of secretKeys) {
      if (Object.hasOwn(options.config, key)) {
        throw invalidSecret(
          `Secret "${key}" must use an explicit preserve, replace, or clear operation.`,
        );
      }
    }

    const { current, storedChannels } = this.assertRevision(
      options.expectedRevision,
    );
    const storedPrevious = current.channels[name] ?? {};
    // Decide the type match once, from the env-resolved stored config: a stored
    // `type` that is itself an environment reference never equals the resolved
    // type the request carries, so gating the stored-form lookup below on the
    // raw value would disagree with this gate, skip the restore, and persist
    // the resolved secret in plaintext. The gate itself has to stay — on a
    // genuine type change the previous type's stored secret must not carry over.
    const hasPreviousOfType = storedPrevious['type'] === options.config.type;
    const previous = hasPreviousOfType ? storedPrevious : {};
    // The same config as it is stored on disk, without env resolution.
    const storedOnDisk = storedChannels[name] ?? {};
    const previousOnDisk = hasPreviousOfType ? storedOnDisk : {};
    const nextConfig: Record<string, unknown> = { ...options.config };
    const storedReferences: Record<string, unknown> = {};
    for (const key of secretKeys) {
      const update = secretUpdates[key] ?? { operation: 'preserve' };
      const value = applySecretUpdate(previous[key], update);
      if (value !== undefined) nextConfig[key] = value;
      // Validation below runs against the resolved value; what gets persisted
      // keeps the stored reference, so preserving a secret does not bake the
      // resolved literal into the settings file. A field that does not declare
      // `envResolvable` is left out: a hand-written reference there is a value
      // this store's own validator rejects, and writing it back would make
      // every later upsert of the channel fail on a field the caller never sent.
      if (
        update.operation === 'preserve' &&
        previousOnDisk[key] !== undefined &&
        envResolvableKeys.has(key)
      ) {
        storedReferences[key] = previousOnDisk[key];
      }
    }
    // The same restore for the edited channel's non-secret environment
    // references. `GET channels` hands the editor the env-resolved snapshot, so
    // a client can only echo the resolved literal back; without this pass,
    // saving any unrelated field would replace the user's `$VAR` with that
    // literal for this channel while sibling channels keep theirs. Only a value
    // the client returned unchanged is restored, so a deliberate edit still
    // persists what was submitted.
    for (const field of plugin.management.fields) {
      const key = field.key;
      if (!field.envResolvable || secretKeys.has(key)) continue;
      const onDisk = previousOnDisk[key];
      if (typeof onDisk !== 'string' || !isEnvironmentReference(onDisk)) {
        continue;
      }
      if (nextConfig[key] !== previous[key]) continue;
      storedReferences[key] = onDisk;
    }
    try {
      parseChannelOutputMode(
        name,
        nextConfig['outputMode'],
        plugin.supportsOutputMode === true,
      );
    } catch (error) {
      throw invalidConfig(
        error instanceof Error ? error.message : String(error),
      );
    }
    assertManagedConfig(
      nextConfig,
      previous,
      plugin.supportsOutputMode === true
        ? [...plugin.management.fields, CHANNEL_OUTPUT_MODE_FIELD]
        : plugin.management.fields,
    );
    const multiSessionError = multiSessionCompatibilityError(name, {
      multiSession: nextConfig['multiSession'] === true,
      sessionRotation: parseSessionRotationConfig(
        name,
        nextConfig['sessionRotation'],
      ),
      // Same resolution the parser uses, so an existing multiSession channel
      // with no stored scope is not re-scoped to the plugin default and
      // rejected on every save.
      sessionScope: effectiveSessionScope(
        nextConfig,
        nextConfig['multiSession'] === true,
        plugin,
      ),
      groupHistoryLimit: nextConfig['groupHistoryLimit'],
      groups: isRecord(nextConfig['groups']) ? nextConfig['groups'] : {},
      webhooks: nextConfig['webhooks'],
    });
    if (multiSessionError) throw invalidConfig(multiSessionError);
    try {
      const routing = parseMessageRoutingConfig(name, nextConfig);
      if (routing.messageRoutes !== undefined)
        nextConfig['messageRoutes'] = routing.messageRoutes;
      if (routing.defaultMessageRoute !== undefined)
        nextConfig['defaultMessageRoute'] = routing.defaultMessageRoute;
    } catch (error) {
      throw invalidConfig(
        error instanceof Error ? error.message : String(error),
      );
    }
    let crossFieldError: unknown;
    try {
      crossFieldError = plugin.management.validateConfig?.(nextConfig);
      if (crossFieldError instanceof Promise) {
        // A non-async validateConfig can still return a rejected Promise; the
        // backstop below throws without awaiting it, so attach a handler to
        // keep the rejection from terminating the daemon.
        void crossFieldError.catch(() => {});
      }
    } catch (error) {
      throw invalidConfig(
        `Channel validateConfig failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (crossFieldError !== undefined) {
      throw invalidConfig(
        typeof crossFieldError === 'string'
          ? crossFieldError
          : 'Channel validateConfig must return a string error message.',
      );
    }

    const channels = {
      ...storedChannels,
      [name]: { ...nextConfig, ...storedReferences },
    };
    saveSettings(
      channelSettingsScope(this.workspaceCwd),
      { channels },
      ['channels'],
      { throwOnWriteFailure: true },
    );
    return this.snapshot();
  }

  async remove(
    name: string,
    options: ChannelSettingsMutationOptions,
  ): Promise<ChannelSettingsSnapshot> {
    assertSafeChannelName(name);
    const { current, storedChannels } = this.assertRevision(
      options.expectedRevision,
    );
    const configured = Object.hasOwn(current.channels, name);
    if (!configured) {
      if (!current.startupNames.includes(name)) return current;
      // The config is already gone from this scope; only a stale startup
      // selection can remain. Write just that selection — replacing the
      // whole `channels` subtree would erase entries the read view filters
      // out (and this delete never touched), such as legacy scalar values.
      saveSettings(
        channelSettingsScope(this.workspaceCwd),
        {
          serve: {
            channels: current.startupNames.filter(
              (startupName) => startupName !== name,
            ),
          },
        },
        ['serve', 'channels'],
        { throwOnWriteFailure: true },
      );
      return this.snapshot();
    }
    const channels = { ...storedChannels };
    delete channels[name];
    const hasAllSentinel = current.startupNames.some(isAllStartupName);
    const startupNames = hasAllSentinel
      ? Object.keys(channels).some(
          (channelName) => !isAllStartupName(channelName),
        )
        ? ['all']
        : []
      : current.startupNames.filter((startupName) => startupName !== name);
    saveSettings(
      channelSettingsScope(this.workspaceCwd),
      { channels, serve: { channels: startupNames } },
      ['channels'],
      { throwOnWriteFailure: true },
    );
    return this.snapshot();
  }

  async setStartupNames(
    names: readonly string[],
    options: ChannelSettingsMutationOptions,
  ): Promise<ChannelSettingsSnapshot> {
    for (const name of names) {
      assertSafeChannelName(name);
    }
    this.assertRevision(options.expectedRevision);
    saveSettings(
      channelSettingsScope(this.workspaceCwd),
      { serve: { channels: [...names] } },
      ['serve', 'channels'],
      { throwOnWriteFailure: true },
    );
    return this.snapshot();
  }

  private assertRevision(expectedRevision: string): {
    current: ChannelSettingsSnapshot;
    storedChannels: Record<string, Record<string, unknown>>;
  } {
    const values = workspaceValues(this.workspaceCwd);
    const current = snapshotFrom(values);
    if (current.revision !== expectedRevision) {
      throw new ChannelSettingsError(
        'channel_settings_conflict',
        'Channel settings changed; reload before trying again.',
      );
    }
    return { current, storedChannels: values.storedChannels };
  }
}
