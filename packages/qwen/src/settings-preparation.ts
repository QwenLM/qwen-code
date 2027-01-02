/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { loadCliRuntimeHelpers } from '@qwen-code/cli';
import {
  MergeStrategy,
  SettingsService,
  mutateSettingsFile,
  type CustomProviderSetting,
  type InitializeSettingsOptions,
  type LoadedSettings,
  type LoadedSettingsFile,
  type LoadedSettingsHost,
  type LoadedSettingsSnapshot,
  type MergedSettings,
  type ResolveSettingsOptions,
  type Settings,
  type SettingsFileMutation,
  type SettingsFileSource,
  type SettingsMutationOptions,
  type SettingsSchema,
  type SettingsSchemaDefaults,
  type UserSettingsSource,
} from '@qwen-code/resource';
import { parse as parseEnvFile } from 'dotenv';
import {
  addCliModelToSettingsText,
  isHeadlessRun,
} from './cli-model-overlay.js';
import { PRIVATE_PARENT_CAPABILITY_ENV } from './acp/daemon-protocol.js';
import { isLegacyFolderTrusted } from './legacy-folder-trust.js';
import {
  AUX_MODEL_ROUTING_KEYS,
  findRoutingProvider,
  resolveLegacyGenerationOverrides,
  type LegacyGenerationOverrides,
  type ProviderIds,
} from './legacy-providers.js';
import {
  isRecord,
  type LegacyMigrationScope,
  type SettingsRoot,
} from './legacy-settings-keys.js';
import {
  adaptLegacySettingsText,
  dropRepeatedSettings,
  resolveEnvOpenAIProviderSetting,
  stripJsonc,
} from './legacy-settings-migration.js';
import {
  writeBackEdit,
  writeBackMutation,
  type WriteBackContext,
} from './legacy-settings-writeback.js';
import {
  labelLegacyToolNames,
  legacyToolNamesMessage,
} from './legacy-tool-settings.js';
import {
  loadWithTelemetryEnv,
  optsOut,
  pickShellTelemetryEnv,
  usageStatisticsFromEnv,
} from './telemetry-env.js';

function setUsageStatistics(settings: Settings, enabled?: boolean): void {
  if (enabled === undefined) return;
  settings.privacy = { ...settings.privacy, usageStatisticsEnabled: enabled };
}

type LayerName = 'user' | 'project' | 'local' | 'flag';

function describeLegacyToolNamesInLayers(
  layers: ReadonlyArray<readonly [LayerName, LoadedSettingsFile]>,
): string | undefined {
  return legacyToolNamesMessage(
    layers.flatMap(([layer, file]) => {
      const label =
        layer !== 'flag'
          ? `${layer} settings (${file.path})`
          : file.path && file.path !== '<flag>'
            ? `--settings (${file.path})`
            : '--settings';
      return labelLegacyToolNames(label, file.originalSettings);
    }),
  );
}

const TRUST_DIRECTORIES = ['permissions', 'trustDirectories'];

function stringEntries(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function isInside(path: string, directory: string): boolean {
  const rel = relative(resolve(directory), path);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

// The projection a guarded host reads for, which refreshSettingsRules() can
// hand to another projection.
const hostOwners = new WeakMap<LoadedSettingsHost, LoadedSettings>();

type SettingsInternals = {
  host: LoadedSettingsHost;
  _projectFile: LoadedSettingsFile;
  _merged: MergedSettings;
  _snapshot: LoadedSettingsSnapshot;
  ownWriteIds: Set<string>;
};

const concatWrappedHosts = new WeakSet<LoadedSettingsHost>();

/**
 * 0.28 declared `context.includeDirectories` with MergeStrategy.CONCAT, whereas
 * harness `permissions.additionalDirectories` defaults to replace. Concatenate
 * across all active layers in priority order so higher scopes do not drop
 * lower-scope directories.
 */
function concatAdditionalDirectories(
  merged: MergedSettings,
  user: Settings,
  project: Settings,
  trusted: boolean,
  local?: Settings,
  flag?: Settings,
): MergedSettings {
  const layers = [user, ...(trusted ? [project, local] : []), flag];
  const directories: string[] = [];
  let hasAny = false;
  for (const layer of layers) {
    const value = layer?.permissions?.additionalDirectories;
    if (Array.isArray(value)) {
      hasAny = true;
      directories.push(...value);
    }
  }
  if (!hasAny) return merged;
  return {
    ...merged,
    permissions: {
      ...merged.permissions,
      additionalDirectories: directories,
    },
  };
}

function hasExplicitRoutingAtOrAbove(
  layers: readonly Settings[],
  fromIndex: number,
  providerId: string,
  purpose: string,
): boolean {
  for (let i = fromIndex; i < layers.length; i += 1) {
    const providers = (layers[i] as SettingsRoot)['providers'];
    const entry = isRecord(providers) ? providers[providerId] : undefined;
    const routing = isRecord(entry) ? entry['routing'] : undefined;
    if (isRecord(routing) && routing[purpose] !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * Reconciles cross-layer `fastModel` and `compactionModel` onto
 * `merged.providers.<id>.routing` so workspace/local/flag overrides resolve
 * against user-defined providers and replace lower-layer derived routing.
 */
function mergeAuxiliaryModelRouting(
  merged: MergedSettings,
  user: Settings,
  project: Settings,
  trusted: boolean,
  local?: Settings,
  flag?: Settings,
): MergedSettings {
  const rawProviders = (merged as SettingsRoot)['providers'];
  if (!isRecord(rawProviders) || Object.keys(rawProviders).length === 0) {
    return merged;
  }
  const activeLayers = [
    user,
    ...(trusted ? [project, local] : []),
    flag,
  ].filter((layer): layer is Settings => isRecord(layer));

  const nextProviders: SettingsRoot = { ...rawProviders };
  let changed = false;

  for (const [key, purposes] of AUX_MODEL_ROUTING_KEYS) {
    let winningIndex = -1;
    let winningSelector: string | undefined;
    for (let i = activeLayers.length - 1; i >= 0; i -= 1) {
      const layer = activeLayers[i] as SettingsRoot;
      if (!Object.hasOwn(layer, key) || layer[key] === undefined) continue;
      winningIndex = i;
      const candidate = layer[key];
      winningSelector =
        typeof candidate === 'string' && candidate.trim().length > 0
          ? candidate
          : undefined;
      break;
    }
    if (winningIndex === -1) continue;

    const winningMatch =
      winningSelector === undefined
        ? undefined
        : findRoutingProvider(nextProviders, winningSelector);
    if (winningSelector !== undefined && !winningMatch) continue;

    for (let i = 0; i < winningIndex; i += 1) {
      const lowerSelector = (activeLayers[i] as SettingsRoot)[key];
      if (
        typeof lowerSelector !== 'string' ||
        lowerSelector.trim().length === 0 ||
        lowerSelector === winningSelector
      ) {
        continue;
      }
      const lowerMatch = findRoutingProvider(nextProviders, lowerSelector);
      if (!lowerMatch) continue;
      const provider = nextProviders[lowerMatch.id];
      if (!isRecord(provider) || !isRecord(provider['routing'])) continue;
      const nextRouting: SettingsRoot = { ...provider['routing'] };
      let removed = false;
      for (const purpose of purposes) {
        if (nextRouting[purpose] !== lowerMatch.modelId) continue;
        if (
          !hasExplicitRoutingAtOrAbove(
            activeLayers,
            i + 1,
            lowerMatch.id,
            purpose,
          )
        ) {
          delete nextRouting[purpose];
          removed = true;
        }
      }
      if (removed) {
        const nextProvider = { ...provider };
        if (Object.keys(nextRouting).length > 0) {
          nextProvider['routing'] = nextRouting;
        } else {
          delete nextProvider['routing'];
        }
        nextProviders[lowerMatch.id] = nextProvider;
        changed = true;
      }
    }

    if (!winningMatch) continue;
    const provider = nextProviders[winningMatch.id];
    if (!isRecord(provider)) continue;
    const routing = isRecord(provider['routing']) ? provider['routing'] : {};
    const updates: Array<readonly [string, string]> = [];
    for (const purpose of purposes) {
      if (routing[purpose] === winningMatch.modelId) continue;
      if (
        routing[purpose] !== undefined &&
        (winningIndex === 0 ||
          hasExplicitRoutingAtOrAbove(
            activeLayers,
            winningIndex,
            winningMatch.id,
            purpose,
          ))
      ) {
        continue;
      }
      updates.push([purpose, winningMatch.modelId]);
    }
    if (updates.length > 0) {
      nextProviders[winningMatch.id] = {
        ...provider,
        routing: {
          ...routing,
          ...Object.fromEntries(updates),
        },
      };
      changed = true;
    }
  }

  if (!changed) return merged;
  return {
    ...merged,
    providers: nextProviders,
  } as MergedSettings;
}

function finalizeMergedSettings(
  merged: MergedSettings,
  user: Settings,
  project: Settings,
  trusted: boolean,
  local?: Settings,
  flag?: Settings,
): MergedSettings {
  return mergeAuxiliaryModelRouting(
    concatAdditionalDirectories(merged, user, project, trusted, local, flag),
    user,
    project,
    trusted,
    local,
    flag,
  );
}

function ensureConcatAdditionalDirectories(settings: LoadedSettings): void {
  const internals = settings as unknown as SettingsInternals;
  const { host } = internals;
  if (!concatWrappedHosts.has(host)) {
    concatWrappedHosts.add(host);
    const baseMerge = host.merge.bind(host);
    host.merge = (user, project, trusted, local, flag) =>
      finalizeMergedSettings(
        baseMerge(user, project, trusted, local, flag),
        user,
        project,
        trusted,
        local,
        flag,
      );
  }
  const nextMerged = finalizeMergedSettings(
    internals._merged,
    settings.user.settings,
    internals._projectFile.settings,
    settings.isTrusted,
    settings.local.settings,
    settings.flag.settings,
  );
  if (nextMerged !== internals._merged) {
    internals._merged = nextMerged;
    internals._snapshot = {
      ...internals._snapshot,
      merged: nextMerged,
    };
  }
}

function describeProjectLegacyToolNames(
  settings: LoadedSettings,
): string | undefined {
  return describeLegacyToolNamesInLayers([
    ['project', (settings as unknown as SettingsInternals)._projectFile],
    ['local', settings.local],
  ]);
}

/**
 * A session applies later settings without resolve(): watcher and manual
 * reloads, writes, trusting the folder, and new flag settings. Each is
 * rejected before it takes effect when it would bring in a 0.28 tool name.
 */
function guardLaterSettings(settings: LoadedSettings): void {
  // The kernel builds this projection itself, so reach its internals.
  const internals = settings as unknown as SettingsInternals;
  const { host } = internals;
  const guarded = hostOwners.has(host);
  hostOwners.set(host, settings);

  // Reloads read every file before applying any, so a throw keeps them all.
  if (!guarded) {
    const readFile = host.readFile.bind(host);
    host.readFile = (path, errors, source) => {
      const file = readFile(path, errors, source);
      const owner = hostOwners.get(host)!;
      const layer: LayerName | undefined =
        path === owner.user.path
          ? 'user'
          : !owner.isTrusted
            ? undefined
            : path === (owner as unknown as SettingsInternals)._projectFile.path
              ? 'project'
              : path === owner.local.path
                ? 'local'
                : undefined;
      const message =
        layer && describeLegacyToolNamesInLayers([[layer, { ...file, path }]]);
      if (message) throw new Error(message);
      return file;
    };
  }

  // The kernel reports a throwing mutation as a failed write and keeps the
  // file. The folder trust dialog then ends the session, as a 0.28 name in
  // trusted project settings would at the next start.
  const mutateScope = settings.mutateScope.bind(settings);
  settings.mutateScope = (scope, mutation) =>
    mutateScope(scope, (editor) => {
      const trustedBefore = new Set(
        stringEntries(editor.get(TRUST_DIRECTORIES)),
      );
      mutation(editor);
      const message = legacyToolNamesMessage(
        labelLegacyToolNames(`${scope.toLowerCase()} settings`, {
          permissions: editor.get('permissions'),
          tools: editor.get('tools'),
          hooks: editor.get('hooks'),
        }),
      );
      if (message) throw new Error(message);
      const projectPath = internals._projectFile.path;
      const trustsProject =
        !settings.isTrusted &&
        projectPath.length > 0 &&
        stringEntries(editor.get(TRUST_DIRECTORIES)).some(
          (directory) =>
            !trustedBefore.has(directory) && isInside(projectPath, directory),
        );
      const projectMessage =
        trustsProject && describeProjectLegacyToolNames(settings);
      if (projectMessage) throw new Error(projectMessage);
    });

  const setTrusted = settings.setTrusted.bind(settings);
  settings.setTrusted = (isTrusted) => {
    const message =
      isTrusted &&
      !settings.isTrusted &&
      describeProjectLegacyToolNames(settings);
    if (message) throw new Error(message);
    setTrusted(isTrusted);
  };

  const setFlagSettings = settings.setFlagSettings.bind(settings);
  settings.setFlagSettings = (flag, errors) => {
    const message = describeLegacyToolNamesInLayers([['flag', flag]]);
    if (message) throw new Error(message);
    setFlagSettings(flag, errors);
  };
}

function readEnvFile(configDir: string): Record<string, string> {
  try {
    return parseEnvFile(readFileSync(join(configDir, '.env')));
  } catch {
    return {};
  }
}

export interface QwenSettingsOptions {
  /** A headless `-m` id to declare on the current user provider in memory. */
  readonly cliModel?: string;
  /** Declare an `openai` user provider from OPENAI_* variables in memory. */
  readonly envAuth?: boolean;
  /**
   * The environment that env auth reads, taken before the CLI loads a `.env`:
   * a project `.qwen/.env` must not point the user's key at its own baseUrl.
   * The telemetry variables in it are the user's for the same reason.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Decide folder trust as the daemon does. The kernel trusts every folder in
   * a headless run, which its ACP child is, and never reads the 0.x decisions.
   */
  readonly legacyFolderTrust?: boolean;
}

/**
 * Product settings service for Qwen Code Next:
 * - QWEN_USAGE_STATISTICS_ENABLED, from the shell or a `.env`, overrides
 *   `privacy.usageStatisticsEnabled` (default true) in memory, as in 0.x.
 * - Files keep the 0.28 keys. Every settings source accessor adapts them in
 *   memory on read, and writes go back under them (legacy-settings-writeback).
 * - On initialize, new keys that only repeat their 0.28 key are dropped from
 *   the user settings.json (skipped on a read-only FS).
 * - With `envAuth`, user settings without providers declare an `openai`
 *   provider from OPENAI_* variables in memory, as 0.28 authenticated.
 * - With `cliModel`, user settings declare that `-m` id on the current
 *   provider in memory, so an id the provider never listed is sent as is.
 * - Session settings that name a 0.28 tool are a startup error, and later
 *   changes that bring one in are rejected: the rule would silently match
 *   nothing and loosen deny lists and hooks.
 * - With `legacyFolderTrust`, a folder is trusted when 0.x trusts it.
 */
export class QwenSettingsService extends SettingsService {
  // Cache proxies per underlying source without mutating the source instance.
  // Per service, since the user-scope read depends on this service's options.
  private readonly wrappedSources = new WeakMap<
    SettingsFileSource,
    SettingsFileSource
  >();

  private readonly providerIds: ProviderIds = new Map();

  private createFatalError?: (message: string) => Error;
  private userConfigDir?: string;

  private readonly shellTelemetryEnv: ReturnType<typeof pickShellTelemetryEnv>;

  constructor(private readonly options: QwenSettingsOptions = {}) {
    super();
    this.shellTelemetryEnv = pickShellTelemetryEnv(options.env ?? process.env);
  }

  override getSchema(defaults: SettingsSchemaDefaults): SettingsSchema {
    const base = super.getSchema(defaults);
    const permissions = base['permissions'];
    const additionalDirectories =
      permissions?.properties?.['additionalDirectories'];
    if (!permissions?.properties || !additionalDirectories) return base;
    return {
      ...base,
      permissions: {
        ...permissions,
        properties: {
          ...permissions.properties,
          additionalDirectories: {
            ...additionalDirectories,
            mergeStrategy: MergeStrategy.CONCAT,
          },
        },
      },
    };
  }

  override initialize(options: InitializeSettingsOptions): void {
    if (!this.isInitialized) {
      const settingsPath = options.userSettingsPath
        ? resolve(options.userSettingsPath)
        : join(resolve(options.userConfigDir), 'settings.json');
      this.userConfigDir = dirname(settingsPath);
      if (existsSync(settingsPath)) {
        try {
          mutateSettingsFile(settingsPath, (latest) =>
            dropRepeatedSettings(latest),
          );
        } catch {
          // Read-only filesystem, lock timeout, or malformed JSON: degrade
          // gracefully to in-memory read adaptation without blocking startup.
        }
      }
    }
    super.initialize(options);
  }

  override configureDefaults(
    ...args: Parameters<SettingsService['configureDefaults']>
  ): void {
    // Like the base context, the first value wins.
    this.createFatalError ??= args[1].createFatalError;
    const [rules, context] = args;
    const { loadEnvironment, mergeSettings } = context;
    const { legacyFolderTrust } = this.options;
    super.configureDefaults(rules, {
      ...context,
      ...(legacyFolderTrust && {
        resolveTrust: (_settings, folder) => isLegacyFolderTrusted(folder),
      }),
      ...(loadEnvironment && {
        loadEnvironment: (settings, folder, trusted) => {
          const shell = this.shellTelemetryEnv;
          const user = this.userConfigDir
            ? readEnvFile(this.userConfigDir)
            : {};
          loadWithTelemetryEnv(shell, user, () =>
            loadEnvironment(
              settings,
              folder,
              legacyFolderTrust ? isLegacyFolderTrusted(folder) : trusted,
            ),
          );
          // resolve() merges before it loads the .env and keeps that object.
          setUsageStatistics(settings, usageStatisticsFromEnv());
          // An ACP or SDK host reports its start before it knows a project, so
          // the kernel resolves it for the home directory. Honor an opt-out in
          // the launch directory for that report, but not for later sessions.
          if (
            folder === resolve(homedir()) &&
            optsOut(readEnvFile(join(process.cwd(), '.qwen')), shell)
          ) {
            setUsageStatistics(settings, false);
          }
        },
      }),
      ...(mergeSettings && {
        mergeSettings: (user, project, trusted, local, flag) => {
          const merged = finalizeMergedSettings(
            mergeSettings(user, project, trusted, local, flag),
            user,
            project,
            trusted,
            local,
            flag,
          );
          setUsageStatistics(merged, usageStatisticsFromEnv());
          // The kernel ignores the decision when its own settings, which may
          // be another file, turn folder trust off.
          return trusted || !legacyFolderTrust
            ? merged
            : {
                ...merged,
                security: {
                  ...merged.security,
                  folderTrust: { enabled: true },
                },
              };
        },
      }),
    });
  }

  // Only session services get a fatal error factory; command readers such as
  // `qwen mcp list` keep working so the file can still be inspected.
  override resolve(options: ResolveSettingsOptions): LoadedSettings {
    const settings = super.resolve(options);
    ensureConcatAdditionalDirectories(settings);
    this.connectWriteBack(settings);
    if (!this.createFatalError) {
      // Resolved before the service had its rules: refreshSettingsRules()
      // re-resolves (and checks) through here and adopts that host, so guard
      // this projection then.
      const refresh = settings.refreshSettingsRules.bind(settings);
      settings.refreshSettingsRules = () => {
        refresh();
        ensureConcatAdditionalDirectories(settings);
        if (this.createFatalError) guardLaterSettings(settings);
      };
      return settings;
    }
    const message = describeLegacyToolNamesInLayers([
      ['user', settings.user],
      ...(settings.isTrusted
        ? ([
            ['project', settings.project],
            ['local', settings.local],
          ] as const)
        : []),
      ['flag', settings.flag],
    ]);
    if (message) throw this.createFatalError(message);
    guardLaterSettings(settings);
    return settings;
  }

  override getUserSettingsSource(filePath: string): UserSettingsSource {
    return this.wrapSource(super.getUserSettingsSource(filePath), 'user');
  }

  override getCompatibleUserSettingsSource(
    filePath: string,
  ): UserSettingsSource | undefined {
    const source = super.getCompatibleUserSettingsSource(filePath);
    return source ? this.wrapSource(source, 'user') : undefined;
  }

  override peekUserSettingsSource(
    filePath?: string,
  ): UserSettingsSource | undefined {
    const source = super.peekUserSettingsSource(filePath);
    return source ? this.wrapSource(source, 'user') : undefined;
  }

  override getProjectSettingsSources(
    projectPath: string,
    localPath: string,
  ): { project: SettingsFileSource; local: SettingsFileSource } {
    const sources = super.getProjectSettingsSources(projectPath, localPath);
    return {
      project: this.wrapSource(sources.project, 'project'),
      local: this.wrapSource(sources.local, 'local'),
    };
  }

  /** The user file as it is on disk, for scopes that need its providers. */
  private userSettingsFor(
    scope: LegacyMigrationScope,
  ): SettingsRoot | undefined {
    if (scope === 'user') return undefined;
    try {
      const text = super.peekUserSettingsSource()?.read();
      const settings: unknown = text && JSON.parse(stripJsonc(text));
      return isRecord(settings) ? settings : undefined;
    } catch {
      return undefined;
    }
  }

  /** What reads and writes of a file depend on, besides the file itself. */
  private contextFor(scope: LegacyMigrationScope): WriteBackContext {
    const { envAuth, env } = this.options;
    const userPath = super.peekUserSettingsSource()?.path;
    return {
      scope,
      user: this.userSettingsFor(scope),
      providerIds: this.providerIds,
      envAuth,
      ...(envAuth
        ? {
            env: {
              // 0.28 read OPENAI_* from the user .env before authenticating;
              // the kernel loads that file only after it has read settings.
              ...(userPath ? readEnvFile(dirname(userPath)) : {}),
              ...(env ?? process.env),
            },
          }
        : {}),
    };
  }

  private cachedRawUserText: string | undefined;
  private cachedRawUserRoot: SettingsRoot | undefined;

  /**
   * Resolves legacy 0.x `generationConfig.samplingParams` and `extra_body`
   * for a provider/model pair from raw user settings (cached by raw text).
   */
  resolveLegacyGenerationOverrides(
    providerId: string,
    modelKey: string,
  ): LegacyGenerationOverrides | undefined {
    const raw = super.peekUserSettingsSource()?.read();
    if (raw === undefined) {
      this.cachedRawUserText = undefined;
      this.cachedRawUserRoot = undefined;
      return undefined;
    }
    if (raw !== this.cachedRawUserText) {
      this.cachedRawUserText = raw;
      try {
        const parsed: unknown = JSON.parse(stripJsonc(raw));
        this.cachedRawUserRoot = isRecord(parsed) ? parsed : undefined;
      } catch {
        this.cachedRawUserRoot = undefined;
      }
    }
    if (!this.cachedRawUserRoot) return undefined;
    return resolveLegacyGenerationOverrides(
      this.cachedRawUserRoot,
      this.providerIds,
      providerId,
      modelKey,
    );
  }

  /**
   * Resolves the in-memory `openai` provider derived from `OPENAI_*` variables
   * when `envAuth` is enabled and user settings declare no providers. Kept out
   * of the adapted settings projection so provider management never lists an
   * unsaved env-only provider as editable or deletable.
   */
  resolveEnvOpenAIProvider(): CustomProviderSetting | undefined {
    if (!this.options.envAuth) return undefined;
    const raw = super.peekUserSettingsSource()?.read();
    let target: SettingsRoot = {};
    if (raw !== undefined) {
      try {
        const parsed: unknown = JSON.parse(stripJsonc(raw));
        if (!isRecord(parsed)) return undefined;
        target = parsed;
      } catch {
        return undefined;
      }
    }
    const context = this.contextFor('user');
    return resolveEnvOpenAIProviderSetting(
      target,
      { env: context.env, providerIds: context.providerIds },
      this.options.cliModel,
    );
  }

  /** What the kernel reads for the text of a settings file. */
  private adaptText(
    text: string | undefined,
    scope: LegacyMigrationScope,
  ): string | undefined {
    const { cliModel } = this.options;
    const adapted = adaptLegacySettingsText(text, {
      ...this.contextFor(scope),
      omitEnvProvider: scope === 'user',
    });
    return scope === 'user' && cliModel
      ? addCliModelToSettingsText(adapted, cliModel)
      : adapted;
  }

  /** Sends edits of the projection to the 0.28 keys and reads them back. */
  private connectWriteBack(settings: LoadedSettings): void {
    // The kernel builds this projection itself, so reach its internals.
    const internals = settings as unknown as SettingsInternals;
    const { host } = internals;
    // After a write the kernel refreshes its values from the raw file.
    // It does not tell project and local files apart; both migrate alike.
    const runtimeValues = host.runtimeValues.bind(host);
    host.runtimeValues = (original, isProject) =>
      runtimeValues(
        JSON.parse(
          this.adaptText(
            JSON.stringify(original),
            isProject ? 'project' : 'user',
          )!,
        ),
        isProject,
      );

    const mutateScope = settings.mutateScope.bind(settings);
    settings.mutateScope = (scope, mutation) => {
      const layer = scope.toLowerCase() as LegacyMigrationScope;
      const file =
        layer === 'project' ? internals._projectFile : settings.forScope(scope);
      // Without a file the edit only changes the values in memory.
      if (file.readOnly || !file.path) return mutateScope(scope, mutation);
      const writeBack = writeBackEdit(mutation, this.contextFor(layer));
      const saved = mutateScope(scope, writeBack.edit);
      if (!saved || !writeBack.needsFile()) return saved;
      let writeId: string | undefined;
      try {
        // Only the user file stores providers this way; another scope would
        // need its write root and protected paths here.
        const written = mutateSettingsFile(file.path, writeBack.file, {
          newFileMode: 0o600,
          onInfrastructureError: internals.host.onInfrastructureError,
        });
        writeId = written.writeId;
        if (written.changed) internals.host.onPersisted?.();
      } catch (error) {
        internals.host.onWriteError?.('save', error);
        return false;
      }
      writeBack.commit();
      const refreshed = mutateScope(scope, writeBack.refresh);
      // The watcher skips our own write, unless it still has to be read back.
      if (refreshed && writeId) internals.ownWriteIds.add(writeId);
      // The kernel has reported a failed read-back, but the save is done.
      return true;
    };
  }

  private wrapSource<T extends SettingsFileSource>(
    source: T,
    scope: LegacyMigrationScope,
  ): T {
    const existing = this.wrappedSources.get(source);
    if (existing) {
      return existing as T;
    }
    const adaptText = this.adaptText.bind(this);
    const contextFor = this.contextFor.bind(this);
    const proxy = new Proxy(source, {
      get(target, prop) {
        if (prop === 'read') {
          return () => adaptText(target.read(), scope);
        }
        if (prop === 'mutate') {
          return (
            mutation: SettingsFileMutation,
            options?: SettingsMutationOptions,
          ) => {
            const writeBack = writeBackMutation(mutation, contextFor(scope));
            const result = target.mutate(writeBack.mutation, options);
            writeBack.commit();
            return result;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    this.wrappedSources.set(source, proxy);
    return proxy;
  }
}

export interface PrepareQwenSettingsOptions {
  /** The last `-m` / `--model` value on the command line. */
  readonly cliModel?: string;
  /** The command line itself asks for a headless run. */
  readonly explicitHeadless?: boolean;
}

export async function prepareQwenSettings(
  options: PrepareQwenSettingsOptions = {},
): Promise<() => void> {
  const env = { ...process.env };
  const { AppFramework } = await loadCliRuntimeHelpers();
  // Keep `-m` model overlay headless-only so interactive provider editing does
  // not treat a transient CLI model as a saved one, while still allowing
  // OPENAI_* environment auth in interactive mode (write-back always starts
  // from disk so env-only providers are never persisted accidentally).
  const headless = isHeadlessRun(options.explicitHeadless ?? false);
  const cliModel = headless ? options.cliModel : undefined;
  // Only a child the daemon started has this variable; the ACP framework
  // removes it later.
  const legacyFolderTrust = env[PRIVATE_PARENT_CAPABILITY_ENV] !== undefined;
  return AppFramework.setSettingsServiceFactory(
    () =>
      new QwenSettingsService({
        cliModel,
        envAuth: true,
        env,
        legacyFolderTrust,
      }),
  );
}
