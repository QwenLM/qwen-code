/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// managed-agent-server allocates Flyway versions by hand under
// classpath:db/managed-schema (SQL migrations). On 2026-09-28 two in-flight
// PRs each added a V16 and merged 23 minutes apart; each branch was green in
// isolation, and Flyway refused to boot the merged result ("Found more than
// one migration with version 16"), leaving main red for two hours (#12940).
// The test that catches a duplicate boots a database and runs only in the slow
// database-backed lanes, after the merge has landed. This check is the fast
// lane: it scans the active Flyway locations, rejects migrations placed
// outside them (including the retired db/migration SQL and Java roots), and
// fails when two live files claim the same version. With FLYWAY_BASE_REF it
// also checks that new versions exceed the highest published version.

import { existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  LOCATIONS,
  MIGRATION_SOURCES,
  compareMigrationVersions,
  isMigrationFile,
  isMigrationPath,
  migrationFiles,
  migrationVersion,
} from './flyway-migration-utils.js';
import {
  boundWorkflowPath,
  escapeWorkflowCommand,
} from './release-script-utils.js';

const modules = [...new Set(process.argv.slice(2))];
if (modules.length === 0) {
  console.error(
    'usage: node scripts/check-flyway-migrations.js <maven-module-dir>...',
  );
  process.exit(2);
}

// Files shaped like a versioned migration of this source root's kind, anywhere
// under the source root EXCEPT inside a configured Flyway location. A renamed
// location (db/managed-schema → db/changelog) or a file added under the
// retired db/migration directories leaves Flyway blind to it, so it must fail
// here rather than passing silently.
const outOfPlaceFiles = (module, source) => {
  const sourceRoot = path.join(module, ...source.root);
  const configured = LOCATIONS.filter(
    (entry) => entry.suffix === source.suffix,
  ).map((entry) => path.join(module, ...entry.dir));
  const found = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!configured.includes(file)) walk(file);
      } else if (isMigrationFile(entry.name, source.suffix)) {
        found.push(file);
      }
    }
  };
  walk(sourceRoot);
  return found;
};

// A db/managed-schema* sibling under the location's OWN db root — including an
// emptied rename such as db/managed-schemas — marks the location as moved even
// when nothing migration-shaped survives anywhere. A module with no such
// directory at all simply has no sequence to check,
// which is what lets one invocation cover every module that shares the
// classpath namespace below.
const hasMigrationDir = (module, location) => {
  const dbRoot = path.join(module, ...location.dir.slice(0, -1));
  return (
    existsSync(dbRoot) &&
    readdirSync(dbRoot, { withFileTypes: true }).some(
      (entry) =>
        entry.isDirectory() && entry.name.startsWith(location.dir.at(-1)),
    )
  );
};

// Match the module's layout (persistence/ submodule vs module root) when naming
// the expected Flyway location in an empty-location error. A stray under
// <module>/persistence is only ever found when that directory exists, so
// consulting the strays would add nothing to this probe.
const expectedLocationFor = (module) =>
  LOCATIONS.find((location) =>
    existsSync(path.join(module, 'persistence'))
      ? location.dir[0] === 'persistence'
      : location.dir[0] !== 'persistence',
  );

// No Flyway location scans a Java root, so a stray .java migration has nowhere
// to move to: naming only the SQL location invites the author to move the class
// there, where the guard reports the module clean and the migration never runs.
const javaMigrationNote = (misplaced, dir) =>
  misplaced.some((file) => file.toLowerCase().endsWith('.java'))
    ? '; a .java migration is never loaded, so it must become a versioned ' +
      `.sql file under ${dir}`
    : '';

let failed = false;
// Flyway resolves classpath:db/managed-schema across every jar on the
// classpath, and managed-agent-server depends on the other modules at compile
// scope, so the modules given in one invocation share one version namespace —
// a version claimed in two modules collides exactly like two files in one
// module do. Collisions are reported only after every module is scanned: one
// ::error:: line per collided version names EVERY claimant (the consumer keys
// its issue on the module and version in this line, so a second line for the
// same version would file a second issue), and a claimant module never prints
// an "all versions unique" summary.
const claimants = new Map();
const scanned = [];
for (const module of modules) {
  if (!existsSync(module)) {
    failed = true;
    console.error(
      `::error::${boundWorkflowPath(module)}: no such Maven module directory`,
    );
    continue;
  }
  let errored = false;
  let count = 0;
  const populatedLocations = [];
  for (const location of LOCATIONS) {
    const files = migrationFiles(
      path.join(module, ...location.dir),
      location.suffix,
    );
    if (files.length > 0) populatedLocations.push(location);
    for (const file of files) {
      count += 1;
      const version = migrationVersion(path.basename(file));
      const group = claimants.get(version) ?? [];
      group.push({ module, file });
      claimants.set(version, group);
    }
  }
  // Out-of-place files must not join the claimants: invisible to Flyway,
  // they cannot collide at runtime — they are reported once per module so
  // downstream log parsers derive one stable issue identity per module.
  const misplaced = MIGRATION_SOURCES.flatMap((source) =>
    outOfPlaceFiles(module, source),
  );
  if (misplaced.length > 0 && populatedLocations.length > 0) {
    // An active location IS populated, so nothing moved: a stray file sits
    // outside the only place Flyway scans. Say that — claiming the location
    // is empty would send the reader hunting a rename that never happened,
    // and the consumer titles the issue from this line.
    const dir = populatedLocations[0].dir.join('/');
    failed = true;
    errored = true;
    console.error(
      `::error::${boundWorkflowPath(module)}: found migration files outside ` +
        `${dir}: ${misplaced.map(boundWorkflowPath).join(', ')}` +
        javaMigrationNote(misplaced, dir),
    );
  } else if (misplaced.length > 0) {
    const dir = expectedLocationFor(module).dir.join('/');
    failed = true;
    errored = true;
    console.error(
      `::error::${boundWorkflowPath(module)}: found no migration under ` +
        `${dir}; if it moved, point this check at the new location: ` +
        `${misplaced.map(boundWorkflowPath).join(', ')}` +
        javaMigrationNote(misplaced, dir),
    );
  } else if (populatedLocations.length === 0) {
    // A location that EXISTS is not moved, however empty: the rename probe
    // fires only when the location directory itself is gone and a
    // managed-schema* sibling took its place.
    const movedLocation = LOCATIONS.find(
      (location) =>
        !existsSync(path.join(module, ...location.dir)) &&
        hasMigrationDir(module, location),
    );
    if (movedLocation) {
      failed = true;
      errored = true;
      console.error(
        `::error::${boundWorkflowPath(module)}: found no migration under ` +
          `${movedLocation.dir.join('/')}; if it moved, point this check at ` +
          'the new location',
      );
    }
  }
  if (!errored && count === 0) {
    console.log(`${module}: no migration directories`);
    continue;
  }
  scanned.push({ module, count, errored });
}
const collided = new Set();
for (const [version, group] of claimants) {
  if (group.length < 2) continue;
  failed = true;
  console.error(
    `::error::${boundWorkflowPath(group[0].module)}: ${group.length} migrations claim version ` +
      `${escapeWorkflowCommand(version)}: ${group.map(({ file }) => boundWorkflowPath(file)).join(', ')}`,
  );
  for (const { module } of group) collided.add(module);
}
const outOfOrder = new Set();
const baseRef = process.env.FLYWAY_BASE_REF;
if (baseRef) {
  const relativeModules = modules.map(
    (module) =>
      path
        .relative(process.cwd(), path.resolve(module))
        .split(path.sep)
        .join('/') || '.',
  );
  let baseEntries;
  try {
    baseEntries = execFileSync(
      'git',
      ['ls-tree', '-r', '--name-only', '-z', baseRef, '--', ...relativeModules],
      { encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean);
  } catch {
    console.error(
      `::error::could not read migration baseline ${boundWorkflowPath(baseRef)}`,
    );
    process.exit(1);
  }
  if (baseEntries.length === 0) {
    console.error(
      `::error::baseline ${boundWorkflowPath(baseRef)} has no files under ` +
        `${relativeModules.map(boundWorkflowPath).join(', ')}; ordering not enforced`,
    );
    process.exit(1);
  }
  const baseFiles = baseEntries.filter((file) =>
    isMigrationPath(relativeModules, file),
  );
  const onBase = new Set(baseFiles.map((file) => path.resolve(file)));
  const removed = new Map(
    baseFiles
      .filter((file) => !existsSync(file))
      .map((file) => [path.posix.basename(file), file]),
  );
  const newestVersion = baseFiles
    .map((file) => migrationVersion(path.posix.basename(file)))
    .sort(compareMigrationVersions)
    .at(-1);
  if (newestVersion === undefined) {
    console.log(
      `ordering not checked: baseline ${boundWorkflowPath(baseRef)} has no migrations under ` +
        relativeModules.map(boundWorkflowPath).join(', '),
    );
  }
  for (const [version, group] of claimants) {
    if (
      newestVersion === undefined ||
      compareMigrationVersions(version, newestVersion) > 0
    )
      continue;
    for (const { module, file } of group) {
      if (onBase.has(path.resolve(file))) continue;
      const previousPath = removed.get(path.basename(file));
      if (previousPath) {
        // A pure move preserves the migration name and Git-normalized bytes.
        const published = execFileSync(
          'git',
          ['rev-parse', `${baseRef}:${previousPath}`],
          { encoding: 'utf8' },
        ).trim();
        const current = execFileSync('git', ['hash-object', '--', file], {
          encoding: 'utf8',
        }).trim();
        if (current === published) continue;
      }
      failed = true;
      outOfOrder.add(module);
      console.error(
        `::error::${boundWorkflowPath(module)}: V${version} is not above V${newestVersion} (newest on base): ${boundWorkflowPath(file)}`,
      );
    }
  }
} else {
  console.log('ordering not checked: FLYWAY_BASE_REF is unset');
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    console.warn(
      '::warning::Flyway migration ordering was not checked: workflow_dispatch has no PR or merge-queue baseline. This run checks migration placement and version uniqueness only.',
    );
  }
}
for (const { module, count, errored } of scanned) {
  if (errored || collided.has(module) || outOfOrder.has(module)) continue;
  console.log(`${module}: ${count} migrations, all versions unique`);
}
process.exitCode = failed ? 1 : 0;
