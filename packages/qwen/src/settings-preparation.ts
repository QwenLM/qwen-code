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
} from './legacy-settings-migration.js';

// Shared per defaults object so every service reuses one compiled validator.
const schemas = new WeakMap<SettingsSchemaDefaults, SettingsSchema>();

// Track already-wrapped sources so repeated getUser/getProject calls stay idempotent.
const wrappedSources = new WeakSet<SettingsFileSource>();

function wrapSourceWithLegacyReadAdapter<T extends SettingsFileSource>(
  source: T,
): T {
  if (wrappedSources.has(source)) {
    return source;
  }
  const originalRead = source.read.bind(source);
  source.read = () => adaptLegacySettingsText(originalRead());
  wrappedSources.add(source);
  return source;
}

/**
 * Product settings service for Qwen Code Next:
 * - Usage statistics are opt-in (default false).
 * - User-level 0.28 settings.json is migrated additively in place on initialize
 *   (preserving comments and legacy keys, degrading to memory-only on read-only FS).
 * - User and project settings sources adapt 0.28 keys in memory on read without
 *   dirtying tracked repository files.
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
            applyLegacySettingsMigration(latest, { mode: 'persist' }),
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
    );
  }

  override getProjectSettingsSources(
    projectPath: string,
    localPath: string,
  ): { project: SettingsFileSource; local: SettingsFileSource } {
    const sources = super.getProjectSettingsSources(projectPath, localPath);
    return {
      project: wrapSourceWithLegacyReadAdapter(sources.project),
      local: wrapSourceWithLegacyReadAdapter(sources.local),
    };
  }
}

export async function prepareQwenSettings(): Promise<() => void> {
  const { AppFramework } = await loadCliRuntimeHelpers();
  return AppFramework.setSettingsServiceFactory(
    () => new QwenSettingsService(),
  );
}
