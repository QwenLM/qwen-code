/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Flyway's naming rules for managed-agent-server's hand-allocated versions,
// shared by check-flyway-migrations.js (one checkout) and
// check-flyway-open-prs.js (open pull requests against main).

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const BREAKING_RESET_LABEL = 'breaking-managed-schema-reset';

// Registered locations match the runtime Flyway scan path
// (`classpath:db/managed-schema`) in Managed Agent Server; versions are
// checked across dependencies. Flyway scans each location AND its
// subdirectories, and nowhere else — a versioned-migration file anywhere
// else under the source roots below (including the retired db/migration
// directories) is invisible to it, so finding one there must fail closed
// instead of passing on what is left.
export const LOCATIONS = [
  {
    dir: ['persistence', 'src', 'main', 'resources', 'db', 'managed-schema'],
    suffix: '.sql',
  },
  { dir: ['src', 'main', 'resources', 'db', 'managed-schema'], suffix: '.sql' },
];

// Source roots probed for out-of-place migrations, including Java roots even
// though no Java migration location is scanned at runtime. Keeping them
// separate from LOCATIONS lets retired db/migration directories fail closed
// without counting their files as live version claimants.
export const MIGRATION_SOURCES = [
  { root: ['persistence', 'src', 'main', 'resources'], suffix: '.sql' },
  { root: ['persistence', 'src', 'main', 'java'], suffix: '.java' },
  { root: ['src', 'main', 'resources'], suffix: '.sql' },
  { root: ['src', 'main', 'java'], suffix: '.java' },
];

// A versioned migration is V<version>__<description>; the version is numeric
// segments joined by dots or underscores.
const MIGRATION_NAME = /^V(\d+(?:[._]\d+)*)__/;

// Flyway compares versions numerically segment by segment, so V016 collides
// with V16 and a trailing .0 segment carries no meaning.
const normalize = (version) =>
  version
    .split(/[._]/)
    .map((segment) => segment.replace(/^0+(?=\d)/, ''))
    .join('.')
    .replace(/(\.0)*$/, '');

export const migrationVersion = (name) =>
  normalize(MIGRATION_NAME.exec(name)[1]);

// Flyway compares versioned migrations numerically segment by segment,
// treating missing trailing segments as 0 (so 6.1 < 7, 7.0 == 7, 7.1 > 7,
// and 10 > 9). BigInt avoids precision loss on timestamp-style versions.
export const compareMigrationVersions = (left, right) => {
  const leftParts = normalize(left).split('.').map(BigInt);
  const rightParts = normalize(right).split('.').map(BigInt);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let i = 0; i < length; i += 1) {
    const a = leftParts[i] ?? 0n;
    const b = rightParts[i] ?? 0n;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
};

// Flyway matches the suffix case-insensitively — V1__b.SQL claims version 1
// exactly like V1__a.sql does.
export const isMigrationFile = (name, suffix) =>
  name.toLowerCase().endsWith(suffix) && MIGRATION_NAME.test(name);

export const isMigrationPath = (modules, file) =>
  modules.some((module) =>
    LOCATIONS.some(
      (location) =>
        file.startsWith(`${path.posix.join(module, ...location.dir)}/`) &&
        isMigrationFile(path.posix.basename(file), location.suffix),
    ),
  );

// Not readdirSync's `recursive`: a Node older than 18.17 ignores it (see
// check-failsafe-reports.js). Flyway scans a location's subdirectories too.
export const migrationFiles = (dir, suffix) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? migrationFiles(path.join(dir, entry.name), suffix)
      : isMigrationFile(entry.name, suffix)
        ? [path.join(dir, entry.name)]
        : [],
  );
};
