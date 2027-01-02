/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Export types
export type { SettingsMigration, MigrationResult } from './types.js';

// Export scheduler
export { MigrationScheduler } from './scheduler.js';

// Export migrations
export { v1ToV2Migration, V1ToV2Migration } from './versions/v1-to-v2.js';
export { v2ToV3Migration, V2ToV3Migration } from './versions/v2-to-v3.js';
export { v3ToV4Migration, V3ToV4Migration } from './versions/v3-to-v4.js';
export { v5ToV4Migration, V5ToV4Migration } from './versions/v5-to-v4.js';

// Import settings version from single source of truth
import { SETTINGS_VERSION } from '../settings.js';

// Ordered array of all migrations for use with MigrationScheduler
// Each migration handles one version transition (N → N+1)
// Order matters: migrations must be sorted by ascending version
import { v1ToV2Migration } from './versions/v1-to-v2.js';
import { v2ToV3Migration } from './versions/v2-to-v3.js';
import { v3ToV4Migration } from './versions/v3-to-v4.js';
import { v5ToV4Migration } from './versions/v5-to-v4.js';
import { MigrationScheduler } from './scheduler.js';
import type { MigrationResult, SettingsMigration } from './types.js';

/**
 * Ordered array of all settings migrations.
 * Use this with MigrationScheduler to run the full migration chain.
 *
 * @example
 * ```typescript
 * const scheduler = new MigrationScheduler(ALL_MIGRATIONS);
 * const result = scheduler.migrate(settings);
 * ```
 */
export const ALL_MIGRATIONS = [
  v1ToV2Migration,
  v2ToV3Migration,
  v3ToV4Migration,
] as const;

/**
 * Downgrade migrations: transforms that bring settings written by a *newer*
 * app version back down to SETTINGS_VERSION. These are intentionally NOT part
 * of the ascending forward chain in {@link ALL_MIGRATIONS}.
 *
 * `v5 -> v4` was added when reverting #5089 (the Protocol/ProviderConfig
 * refactor). Settings already migrated to `$version: 5` carry a modelProviders
 * shape the reverted code cannot read, so they must be converged back to v4.
 */
export const DOWNGRADE_MIGRATIONS = [v5ToV4Migration] as const;

/**
 * Every migration needed to converge any settings file onto SETTINGS_VERSION,
 * whether by upgrading older versions or downgrading newer ones. The scheduler
 * applies each one only when its own `shouldMigrate` matches, so combining the
 * forward and downgrade sets is safe regardless of the input version.
 */
const CONVERGENCE_MIGRATIONS: SettingsMigration[] = [
  ...ALL_MIGRATIONS,
  ...DOWNGRADE_MIGRATIONS,
];

/**
 * Reads a `$version` written as a numeric string, such as `"2"`, as that number.
 *
 * V2 -> V3, V3 -> V4 and V5 -> V4 match `$version` by number, so none of them
 * claims a string and the loader would stamp SETTINGS_VERSION over keys that
 * nothing reads any more. A file V1 -> V2 claims is returned unchanged: V1 -> V2
 * treats a string version as missing, and a number >= 2 would stop it from
 * moving the file's top-level keys.
 */
function withNumericVersion(settings: unknown): unknown {
  const version = (settings as Record<string, unknown> | null)?.['$version'];
  if (
    typeof version !== 'string' ||
    !/^\d+$/.test(version) ||
    v1ToV2Migration.shouldMigrate(settings)
  ) {
    return settings;
  }
  return { ...(settings as object), $version: Number(version) };
}

/**
 * Convenience function that runs all migrations on the given settings.
 * This is the primary entry point for settings migration.
 *
 * @param settings - The settings object to migrate
 * @param scope - The scope of settings being migrated
 * @returns MigrationResult containing the final settings, version, and execution log
 *
 * @example
 * ```typescript
 * const result = runMigrations(settings, 'User');
 * if (result.executedMigrations.length > 0) {
 *   console.log(`Migrated from version ${result.executedMigrations[0].fromVersion} to ${result.finalVersion}`);
 * }
 * ```
 */
export function runMigrations(
  settings: unknown,
  scope: string,
): MigrationResult {
  const scheduler = new MigrationScheduler([...CONVERGENCE_MIGRATIONS], scope);
  return scheduler.migrate(withNumericVersion(settings));
}

/**
 * Checks if the given settings need migration.
 * Returns true only if at least one registered migration would be applied.
 *
 * This function checks:
 * 1. If $version field exists and is a number, or a numeric string that
 *    V1 -> V2 does not claim:
 *    - Returns false only when $version === SETTINGS_VERSION (already current)
 *    - Otherwise (a lower OR higher version) returns true only when at least
 *      one migration can execute for the current settings shape. A version
 *      above SETTINGS_VERSION deliberately falls through here rather than being
 *      short-circuited, so downgrade migrations (e.g. v5 -> v4) can still apply.
 * 2. If $version field is missing or invalid:
 *    - Uses fallback logic by checking individual migrations
 *
 * Note:
 * - Legacy numeric versions that have no executable migrations are handled by
 *   the settings loader via version normalization (bump metadata to current).
 *
 * @param settings - The settings object to check
 * @returns true if migration is needed, false otherwise
 */
export function needsMigration(settings: unknown): boolean {
  if (typeof settings !== 'object' || settings === null) {
    return false;
  }

  const s = withNumericVersion(settings) as Record<string, unknown>;
  const version = s['$version'];
  const hasApplicableMigration = CONVERGENCE_MIGRATIONS.some((migration) =>
    migration.shouldMigrate(s),
  );

  // If $version is a valid number, use version comparison
  if (typeof version === 'number') {
    // Already at the target version — nothing to do. A version above
    // SETTINGS_VERSION is NOT short-circuited here: a downgrade migration
    // (e.g. v5 -> v4) may still apply, so fall through to the guardrail.
    if (version === SETTINGS_VERSION) {
      return false;
    }
    // Guardrail: only report migration-needed if at least one migration can execute.
    return hasApplicableMigration;
  }

  // If $version exists but is not a number (invalid), or is missing:
  // Use fallback logic - check if any migration would be applied
  return hasApplicableMigration;
}
