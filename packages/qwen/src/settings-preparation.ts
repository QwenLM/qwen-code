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
  type SettingsFileSource,
  type SettingsSchema,
  type SettingsSchemaDefaults,
  type SettingsSchemaType,
  type UserSettingsSource,
} from '@qwen-code/resource';
import {
  adaptLegacySettingsText,
  applyLegacySettingsMigration,
  type LegacyMigrationScope,
} from './legacy-settings-migration.js';

// Shared per defaults object so every service reuses one compiled validator.
const schemas = new WeakMap<SettingsSchemaDefaults, SettingsSchema>();

// Cache proxies per underlying source without mutating the source instance.
const wrappedSources = new WeakMap<SettingsFileSource, SettingsFileSource>();

function wrapSourceWithLegacyReadAdapter<T extends SettingsFileSource>(
  source: T,
  scope: LegacyMigrationScope,
): T {
  const existing = wrappedSources.get(source);
  if (existing) {
    return existing as T;
  }
  const proxy = new Proxy(source, {
    get(target, prop) {
      if (prop === 'read') {
        return () => adaptLegacySettingsText(target.read(), { scope });
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  wrappedSources.set(source, proxy);
  return proxy;
}

/**
 * Product settings service for Qwen Code Next:
 * - Usage statistics are opt-in (default false).
 * - User-level 0.28 settings.json is migrated additively in place on initialize
 *   (preserving comments and legacy keys, degrading to memory-only on read-only FS).
 * - All user and project settings source accessors adapt 0.28 keys in memory on
 *   read without dirtying tracked repository files.
 */
export class QwenSettingsService extends SettingsService {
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

  override getUserSettingsSource(filePath: string): UserSettingsSource {
    return wrapSourceWithLegacyReadAdapter(
      super.getUserSettingsSource(filePath),
      'user',
    );
  }

  override getCompatibleUserSettingsSource(
    filePath: string,
  ): UserSettingsSource | undefined {
    const source = super.getCompatibleUserSettingsSource(filePath);
    return source ? wrapSourceWithLegacyReadAdapter(source, 'user') : undefined;
  }

  override peekUserSettingsSource(
    filePath?: string,
  ): UserSettingsSource | undefined {
    const source = super.peekUserSettingsSource(filePath);
    return source ? wrapSourceWithLegacyReadAdapter(source, 'user') : undefined;
  }

  override getProjectSettingsSources(
    projectPath: string,
    localPath: string,
  ): { project: SettingsFileSource; local: SettingsFileSource } {
    const sources = super.getProjectSettingsSources(projectPath, localPath);
    return {
      project: wrapSourceWithLegacyReadAdapter(sources.project, 'project'),
      local: wrapSourceWithLegacyReadAdapter(sources.local, 'local'),
    };
  }
}

export async function prepareQwenSettings(): Promise<() => void> {
  const { AppFramework } = await loadCliRuntimeHelpers();
  return AppFramework.setSettingsServiceFactory(
    () => new QwenSettingsService(),
  );
}
