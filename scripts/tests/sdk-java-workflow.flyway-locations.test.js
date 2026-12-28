/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  LOCATIONS,
  MIGRATION_SOURCES,
  migrationFiles,
} from '../flyway-migration-utils.js';

const APP_YML_PATH =
  'packages/managed-agent-server/server/src/main/resources/application.yml';
const MANAGED_SCHEMA_JAVA_PATH =
  'packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/runtimebroker/managedschema/ManagedSchema.java';

function parseRuntimeLocations(raw) {
  const entries = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  return entries
    .map((entry) => String(entry).trim())
    .filter(Boolean)
    .map((entry) => {
      expect(entry, 'Flyway location must use classpath:').toMatch(
        /^classpath:/,
      );
      return entry.slice('classpath:'.length).replace(/^\/+|\/+$/g, '');
    });
}

describe('Flyway CI locations match runtime declarations', () => {
  it('pins LOCATIONS to application.yml and ManagedSchema.FLYWAY_LOCATION', () => {
    const appConfig = parse(readFileSync(APP_YML_PATH, 'utf8'));
    const appLocations = parseRuntimeLocations(
      appConfig?.spring?.flyway?.locations,
    );

    const managedSchemaSource = readFileSync(MANAGED_SCHEMA_JAVA_PATH, 'utf8');
    const javaMatch =
      /public\s+static\s+final\s+String\s+FLYWAY_LOCATION\s*=\s*"([^"]+)"\s*;/.exec(
        managedSchemaSource,
      );
    expect(javaMatch, 'ManagedSchema.FLYWAY_LOCATION constant').not.toBeNull();
    const javaLocations = parseRuntimeLocations(javaMatch[1]);

    expect(appLocations.length).toBeGreaterThan(0);
    expect(appLocations).toEqual(javaLocations);

    const expectedLocations = appLocations.flatMap((relPath) => {
      const segments = relPath.split('/');
      return [
        {
          dir: ['persistence', 'src', 'main', 'resources', ...segments],
          suffix: '.sql',
        },
        {
          dir: ['src', 'main', 'resources', ...segments],
          suffix: '.sql',
        },
      ];
    });
    expect(LOCATIONS).toEqual(expectedLocations);
  });

  it('keeps both SQL resource and Java source roots probed in MIGRATION_SOURCES', () => {
    const expectedSources = [
      { root: ['persistence', 'src', 'main', 'resources'], suffix: '.sql' },
      { root: ['persistence', 'src', 'main', 'java'], suffix: '.java' },
      { root: ['src', 'main', 'resources'], suffix: '.sql' },
      { root: ['src', 'main', 'java'], suffix: '.java' },
    ];
    expect(MIGRATION_SOURCES).toEqual(expectedSources);

    for (const location of LOCATIONS) {
      expect(
        MIGRATION_SOURCES.some(
          (source) =>
            source.suffix === location.suffix &&
            location.dir.length > source.root.length &&
            location.dir.slice(0, source.root.length).join('/') ===
              source.root.join('/'),
        ),
        `MIGRATION_SOURCES covers ${location.dir.join('/')}`,
      ).toBe(true);
    }
  });

  it('ensures sdk-java.yml scans every module with a migration directory or migration file', () => {
    const workflow = readFileSync('.github/workflows/sdk-java.yml', 'utf8');
    const flywayStep = parse(workflow).jobs['flyway-migrations'].steps.find(
      (step) => step.name === 'Check Flyway migration versions are unique',
    );
    const scannedModules = flywayStep.run
      .replace(/^node scripts\/check-flyway-migrations\.js /, '')
      .split(' ');

    const modules = [
      'packages/managed-agent-server',
      ...readdirSync('packages/sdk-java', { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `packages/sdk-java/${entry.name}`),
    ];
    const owners = modules.filter(
      (module) =>
        LOCATIONS.some((location) =>
          existsSync(join(module, ...location.dir)),
        ) ||
        MIGRATION_SOURCES.some(
          (source) =>
            migrationFiles(join(module, ...source.root), source.suffix).length >
            0,
        ),
    );
    expect(owners.length).toBeGreaterThan(0);
    for (const owner of owners) {
      expect(scannedModules).toContain(owner);
    }
  });
});
