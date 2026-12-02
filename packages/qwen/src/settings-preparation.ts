/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadCliRuntimeHelpers } from '@qwen-code/cli';
import {
  SettingsService,
  mutateSettingsFile,
  type InitializeSettingsOptions,
  type LoadedSettings,
  type ResolveSettingsOptions,
  type SettingsFileSource,
  type SettingsSchema,
  type SettingsSchemaDefaults,
  type SettingsSchemaType,
  type UserSettingsSource,
} from '@qwen-code/resource';
import {
  addCliModelToSettingsText,
  isHeadlessRun,
} from './cli-model-overlay.js';
import {
  adaptLegacySettingsText,
  applyLegacySettingsMigration,
  type LegacyMigrationScope,
} from './legacy-settings-migration.js';
import { findLegacyToolNamesInSettings } from './legacy-tool-settings.js';

// Shared per defaults object so every service reuses one compiled validator.
const schemas = new WeakMap<SettingsSchemaDefaults, SettingsSchema>();

export interface QwenSettingsOptions {
  /** A headless `-m` id to declare on the current user provider in memory. */
  readonly cliModel?: string;
  /** Declare an `openai` user provider from OPENAI_* variables in memory. */
  readonly envAuth?: boolean;
}

/**
 * Product settings service for Qwen Code Next:
 * - Usage statistics are opt-in (default false).
 * - User-level 0.28 settings.json is migrated additively in place on initialize
 *   (preserving comments and legacy keys, degrading to memory-only on read-only FS).
 * - All user and project settings source accessors adapt 0.28 keys in memory on
 *   read without dirtying tracked repository files.
 * - With `envAuth`, user settings without providers declare an `openai`
 *   provider from OPENAI_* variables in memory, as 0.28 authenticated.
 * - With `cliModel`, user settings declare that `-m` id on the current
 *   provider in memory, so an id the provider never listed is sent as is.
 * - Session settings that name a 0.28 tool are a startup error: the rule
 *   would silently match nothing and loosen deny lists and hooks.
 */
export class QwenSettingsService extends SettingsService {
  // Cache proxies per underlying source without mutating the source instance.
  // Per service, since the user-scope read depends on this service's options.
  private readonly wrappedSources = new WeakMap<
    SettingsFileSource,
    SettingsFileSource
  >();

  private createFatalError?: (message: string) => Error;

  constructor(private readonly options: QwenSettingsOptions = {}) {
    super();
  }

  override getSchema(defaults: SettingsSchemaDefaults): SettingsSchema {
    let schema = schemas.get(defaults);
    if (!schema) {
      const base = super.getSchema(defaults) as SettingsSchemaType;
      const { privacy } = base;
      schema = {
        ...base,
        privacy: {
          ...privacy,
          properties: {
            ...privacy.properties,
            usageStatisticsEnabled: {
              ...privacy.properties.usageStatisticsEnabled,
              default: false,
            },
          },
        },
      };
      schemas.set(defaults, schema);
    }
    return schema;
  }

  override initialize(options: InitializeSettingsOptions): void {
    if (!this.isInitialized) {
      const settingsPath = options.userSettingsPath
        ? resolve(options.userSettingsPath)
        : join(resolve(options.userConfigDir), 'settings.json');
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
    super.configureDefaults(...args);
  }

  override resolve(options: ResolveSettingsOptions): LoadedSettings {
    const settings = super.resolve(options);
    this.rejectLegacyToolNames(settings);
    return settings;
  }

  // Only session services get a fatal error factory; command readers such as
  // `qwen mcp list` keep working so the file can still be inspected.
  private rejectLegacyToolNames(settings: LoadedSettings): void {
    if (!this.createFatalError) return;
    const layers = settings.isTrusted
      ? [settings.user, settings.project, settings.local, settings.flag]
      : [settings.user, settings.flag];
    const problems = layers.flatMap((file) =>
      findLegacyToolNamesInSettings(file.originalSettings).map(
        (problem) => `  ${file.path || '--settings'}: ${problem}`,
      ),
    );
    if (problems.length > 0) {
      throw this.createFatalError(
        ['Settings name 0.28 tools:', ...problems].join('\n'),
      );
    }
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
      const text = adaptLegacySettingsText(target.read(), {
        scope,
        envAuth: scope === 'user' && envAuth,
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
  const { AppFramework } = await loadCliRuntimeHelpers();
  // Only headless: interactive provider editing reads the same user source and
  // would show the in-memory provider and model as saved ones.
  const headless = isHeadlessRun(options.explicitHeadless ?? false);
  const cliModel = headless ? options.cliModel : undefined;
  return AppFramework.setSettingsServiceFactory(
    () => new QwenSettingsService({ cliModel, envAuth: headless }),
  );
}
