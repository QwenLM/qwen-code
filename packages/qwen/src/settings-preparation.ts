/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { loadCliRuntimeHelpers } from '@qwen-code/cli';
import {
  SettingsService,
  mutateSettingsFile,
  type InitializeSettingsOptions,
  type LoadedSettings,
  type LoadedSettingsFile,
  type LoadedSettingsHost,
  type ResolveSettingsOptions,
  type Settings,
  type SettingsFileSource,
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
  adaptLegacySettingsText,
  applyLegacySettingsMigration,
  type LegacyMigrationScope,
} from './legacy-settings-migration.js';
import { findLegacyToolNamesInSettings } from './legacy-tool-settings.js';

const USAGE_STATISTICS_ENV = 'QWEN_USAGE_STATISTICS_ENABLED';
const TELEMETRY_DISABLED_ENV = 'QWEN_TELEMETRY_DISABLED';
const TELEMETRY_ENDPOINT_ENV = 'QWEN_TELEMETRY_ENDPOINT';

// As in 0.x: any value other than these turns usage statistics off.
function isUsageStatisticsOn(value: string): boolean {
  return value === 'true' || value === '1';
}

function applyUsageStatisticsEnv(settings: Settings): void {
  const value = process.env[USAGE_STATISTICS_ENV];
  if (value === undefined) return;
  settings.privacy = {
    ...settings.privacy,
    usageStatisticsEnabled: isUsageStatisticsOn(value),
  };
}

/**
 * An ACP or SDK host reports its start before it knows a project, so the
 * kernel loads only the user .env for it. Honor an opt-out in the launch
 * directory too, but never an opt-in: the host is not that project's.
 */
function applyLaunchDirectoryOptOut(): void {
  applyOptOutFrom(readEnvFile(join(process.cwd(), '.qwen')));
}

function applyOptOutFrom(file: Record<string, string>): void {
  const usageStatistics = file[USAGE_STATISTICS_ENV];
  if (usageStatistics !== undefined && !isUsageStatisticsOn(usageStatistics)) {
    process.env[USAGE_STATISTICS_ENV] ??= usageStatistics;
  }
  // The kernel decides which values disable telemetry; none enables it.
  const disabled = file[TELEMETRY_DISABLED_ENV];
  if (disabled !== undefined) process.env[TELEMETRY_DISABLED_ENV] ??= disabled;
}

type LayerName = 'user' | 'project' | 'local' | 'flag';

function labelLegacyToolNames(label: string, settings: unknown): string[] {
  return findLegacyToolNamesInSettings(settings).map(
    (problem) => `  ${label}: ${problem}`,
  );
}

function legacyToolNamesMessage(problems: string[]): string | undefined {
  return problems.length > 0
    ? ['Settings name 0.28 tools:', ...problems].join('\n')
    : undefined;
}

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
};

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
 * - User-level 0.28 settings.json is migrated additively in place on initialize
 *   (preserving comments and legacy keys, degrading to memory-only on read-only FS).
 * - All user and project settings source accessors adapt 0.28 keys in memory on
 *   read without dirtying tracked repository files.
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

  private createFatalError?: (message: string) => Error;
  private userConfigDir?: string;

  constructor(private readonly options: QwenSettingsOptions = {}) {
    super();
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
            applyLegacySettingsMigration(latest, {
              mode: 'persist',
              scope: 'user',
            }),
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
          const endpoint = process.env[TELEMETRY_ENDPOINT_ENV];
          loadEnvironment(
            settings,
            folder,
            legacyFolderTrust ? isLegacyFolderTrusted(folder) : trusted,
          );
          // The kernel skips the user .env when the project has one.
          const userEnv = this.userConfigDir
            ? readEnvFile(this.userConfigDir)
            : {};
          applyOptOutFrom(userEnv);
          // A project must not choose where the user's statistics go.
          const allowedEndpoint = endpoint ?? userEnv[TELEMETRY_ENDPOINT_ENV];
          if (allowedEndpoint === undefined) {
            delete process.env[TELEMETRY_ENDPOINT_ENV];
          } else {
            process.env[TELEMETRY_ENDPOINT_ENV] = allowedEndpoint;
          }
          // resolve() merges before it loads the .env and keeps that object.
          applyUsageStatisticsEnv(settings);
        },
      }),
      ...(mergeSettings && {
        mergeSettings: (user, project, trusted, local, flag) => {
          const merged = mergeSettings(user, project, trusted, local, flag);
          applyUsageStatisticsEnv(merged);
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
    if (!this.createFatalError) {
      // Resolved before the service had its rules: refreshSettingsRules()
      // re-resolves (and checks) through here and adopts that host, so guard
      // this projection then.
      const refresh = settings.refreshSettingsRules.bind(settings);
      settings.refreshSettingsRules = () => {
        refresh();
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

  private wrapSource<T extends SettingsFileSource>(
    source: T,
    scope: LegacyMigrationScope,
  ): T {
    const existing = this.wrappedSources.get(source);
    if (existing) {
      return existing as T;
    }
    const { cliModel, envAuth } = this.options;
    const read = (target: T): string | undefined => {
      const userEnvAuth = scope === 'user' && envAuth;
      const text = adaptLegacySettingsText(target.read(), {
        scope,
        envAuth: userEnvAuth,
        ...(userEnvAuth
          ? {
              env: {
                // 0.28 read OPENAI_* from the user .env before authenticating;
                // the kernel loads that file only after it has read settings.
                ...readEnvFile(dirname(target.path)),
                ...(this.options.env ?? process.env),
              },
            }
          : {}),
      });
      return scope === 'user' && cliModel
        ? addCliModelToSettingsText(text, cliModel)
        : text;
    };
    const proxy = new Proxy(source, {
      get(target, prop) {
        if (prop === 'read') {
          return () => read(target);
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
  applyLaunchDirectoryOptOut();
  const { AppFramework } = await loadCliRuntimeHelpers();
  // Only headless: interactive provider editing reads the same user source and
  // would show the in-memory provider and model as saved ones.
  const headless = isHeadlessRun(options.explicitHeadless ?? false);
  const cliModel = headless ? options.cliModel : undefined;
  // Only a child the daemon started has this variable; the ACP framework
  // removes it later.
  const legacyFolderTrust = env[PRIVATE_PARENT_CAPABILITY_ENV] !== undefined;
  return AppFramework.setSettingsServiceFactory(
    () =>
      new QwenSettingsService({
        cliModel,
        envAuth: headless,
        env,
        legacyFolderTrust,
      }),
  );
}
