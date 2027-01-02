/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boundWorkflowPath } from '../release-script-utils.js';

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'check-flyway-migrations.js',
);
let root;
let baseRef;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-flyway-migrations-'));
  baseRef = '';
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function writeFiles(baseDir, relDir, files) {
  for (const file of files) {
    const target = join(baseDir, relDir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '');
  }
}

// A Maven module holding active db/managed-schema SQL migrations and optional
// retired db/migration files (SQL or Java, module-root or persistence/ layout).
function module(
  name,
  {
    sql = [],
    persistenceSql = [],
    retiredSql = [],
    retiredJava = [],
    persistenceRetiredSql = [],
    persistenceRetiredJava = [],
  } = {},
) {
  const dir = join(root, name);
  writeFiles(dir, 'src/main/resources/db/managed-schema', sql);
  writeFiles(
    dir,
    'persistence/src/main/resources/db/managed-schema',
    persistenceSql,
  );
  writeFiles(dir, 'src/main/resources/db/migration', retiredSql);
  writeFiles(dir, 'src/main/java/db/migration', retiredJava);
  writeFiles(
    dir,
    'persistence/src/main/resources/db/migration',
    persistenceRetiredSql,
  );
  writeFiles(
    dir,
    'persistence/src/main/java/db/migration',
    persistenceRetiredJava,
  );
  return dir;
}

function check(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLYWAY_BASE_REF: baseRef },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

function snapshot() {
  const gitConfig = join(root, 'fixture-gitconfig');
  writeFileSync(gitConfig, '');
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: gitConfig,
      },
    }).trim();
  git('init', '-q');
  git('add', '.');
  git(
    '-c',
    'user.name=Flyway test',
    '-c',
    'user.email=flyway@example.invalid',
    'commit',
    '-q',
    '-m',
    'Published migrations',
  );
  baseRef = git('rev-parse', 'HEAD');
}

function errorLinesOf(output) {
  return output.split('\n').filter((line) => line.startsWith('::error::'));
}

// The forgery fixtures below create filenames only the POSIX lanes allow
// (LF, `:`) — both un-creatable on the Windows lane, where this suite still
// runs. Gate on the CAPABILITY, not the platform, probing once at module
// scope; scripts/tests/review-artifact-upload.test.js sets the precedent.
const newlineNamesWork = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'flyway-name-probe-'));
  try {
    writeFileSync(join(probe, 'a\nb:c'), '');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

describe('check-flyway-migrations', () => {
  it('reports that ordering was not checked when the baseline is unset', () => {
    const dir = module('server', { sql: ['V1__core.sql'] });
    const result = check(dir);
    expect(result.status).toBe(0);
    expect(result.output).toContain(
      'ordering not checked: FLYWAY_BASE_REF is unset',
    );
    expect(result.output).toContain('all versions unique');
  });

  it.each(['workflow_dispatch', 'push'])(
    'reports skipped ordering on %s',
    (event) => {
      vi.stubEnv('GITHUB_EVENT_NAME', event);
      const dir = module('server', { sql: ['V58__new.sql'] });
      const result = check(dir);

      expect(result.status).toBe(0);
      expect(result.output).toContain('all versions unique');
      expect(
        result.output.includes(
          '::warning::Flyway migration ordering was not checked: workflow_dispatch has no PR or merge-queue baseline. This run checks migration placement and version uniqueness only.',
        ),
      ).toBe(event === 'workflow_dispatch');
    },
  );

  it('enforces an explicit baseline on workflow_dispatch without warning about skipped ordering', () => {
    vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_dispatch');
    module('broker', { persistenceSql: ['V64__published.sql'] });
    snapshot();
    module('server', { sql: ['V58__new.sql'] });

    const result = check('server', 'broker');

    expect(result.status).toBe(1);
    expect(result.output).toContain('V58 is not above V64');
    expect(result.output).not.toContain('::warning::');
  });

  it.each([
    ['64', '58', 1],
    ['64', '65', 0],
    ['9', '10', 0],
    ['10_2', '10_1', 1],
    ['10_2', '10_10', 0],
    ['10_2', '10_2_1', 0],
    ['9007199254740992', '9007199254740993', 0],
  ])(
    'ordering against published V%s checks newly added V%s',
    (published, added, status) => {
      module('server', { sql: ['V1__historical.sql'] });
      module('broker', { persistenceSql: [`V${published}__published.sql`] });
      snapshot();
      module('server', { sql: [`V${added}__new.sql`] });
      const result = check('server', 'broker');
      expect(result.status).toBe(status);
      if (status === 1) {
        expect(result.output).toContain('is not above');
        expect(result.output).not.toMatch(/^server:.*all versions unique$/m);
      } else {
        expect(result.output).toContain('all versions unique');
      }
    },
  );

  it.each([
    ['src/main/resources/db/managed-schema', 'server'],
    ['src/main/resources/db/managed-schema', 'broker'],
    ['persistence/src/main/resources/db/managed-schema', 'server'],
  ])(
    'ordering permits an unchanged migration from %s moved into an archive in %s',
    (location, destinationModule) => {
      const filename = 'V64__published.sql';
      const original = join(root, 'server', location, filename);
      mkdirSync(dirname(original), { recursive: true });
      writeFileSync(original, 'published migration\n');
      snapshot();
      const moved = join(
        root,
        destinationModule,
        location,
        'archive',
        filename,
      );
      mkdirSync(dirname(moved), { recursive: true });
      renameSync(original, moved);

      const result = check('server', destinationModule);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain('1 migrations, all versions unique');
      expect(result.output).not.toContain('ordering not checked');
    },
  );

  it.each(['content', 'description', 'copy'])(
    'ordering rejects a relocation that changes the migration %s',
    (change) => {
      const dir = module('server', { sql: ['V64__published.sql'] });
      const original = join(
        dir,
        'src/main/resources/db/managed-schema/V64__published.sql',
      );
      writeFileSync(original, 'published migration\n');
      snapshot();
      const filename =
        change === 'description'
          ? 'V64__replacement.sql'
          : 'V64__published.sql';
      const moved = join(
        dir,
        'src/main/resources/db/managed-schema/archive',
        filename,
      );
      mkdirSync(dirname(moved), { recursive: true });
      writeFileSync(
        moved,
        change === 'content'
          ? 'replacement migration\n'
          : 'published migration\n',
      );
      if (change !== 'copy') unlinkSync(original);

      const result = check('server');
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(
        change === 'copy'
          ? 'migrations claim version 64'
          : 'V64 is not above V64',
      );
    },
  );

  it('ordering rejects reusing a normalized published version even after its file is deleted', () => {
    const broker = module('broker', {
      persistenceSql: ['V10_2__published.sql'],
    });
    snapshot();
    unlinkSync(
      join(
        broker,
        'persistence/src/main/resources/db/managed-schema/V10_2__published.sql',
      ),
    );
    module('server', { sql: ['V010.02.0__replacement.sql'] });
    const result = check('server', 'broker');
    expect(result.status).toBe(1);
    expect(result.output).toContain('V10.2 is not above V10.2');
    expect(result.output).not.toContain('migrations claim version');
  });

  it('excludes retired migration roots from the published maximum', () => {
    const dir = module('server', {
      sql: ['V64__published.sql'],
      retiredSql: ['V99__legacy.sql'],
      retiredJava: ['V100__legacy.java'],
    });
    snapshot();
    unlinkSync(join(dir, 'src/main/resources/db/migration/V99__legacy.sql'));
    unlinkSync(join(dir, 'src/main/java/db/migration/V100__legacy.java'));
    module('server', { sql: ['V65__new.sql'] });
    const result = check('server');
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain('2 migrations, all versions unique');
    expect(result.output).not.toContain('ordering not checked');
  });

  it('ordering rejects an unreadable baseline instead of checking uniqueness alone', () => {
    module('server', { sql: ['V1__core.sql'] });
    snapshot();
    baseRef = 'missing-base-ref';
    const result = check('server');
    expect(result.status).toBe(1);
    expect(result.output).toContain('could not read migration baseline');
  });

  it('keeps global ordering independent of a managed-schema reset override', () => {
    const schema = 'persistence/src/main/resources/db/managed-schema';
    const base = join(root, 'base', schema);
    const head = join(root, 'server', schema);
    for (const dir of [base, head]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'V1__managed_schema.sql'), 'original');
      writeFileSync(join(dir, 'V7__shipped.sql'), '');
    }
    snapshot();
    writeFileSync(join(head, 'V1__managed_schema.sql'), 'reset');
    unlinkSync(join(head, 'V7__shipped.sql'));
    expect(check('server').status).toBe(0);

    writeFileSync(join(head, 'V2__replacement.sql'), '');
    const override = spawnSync(process.execPath, [
      join(dirname(script), 'check-immutable-managed-schema.js'),
      '--allow-breaking-reset',
      base,
      head,
    ]);
    expect(override.status).toBe(0);
    const result = check('server');
    expect(result.status).toBe(1);
    expect(result.output).toContain('V2 is not above V7');
  });

  it('ordering allows the first migration when the baseline contains none', () => {
    module('server', { sql: ['README.md'] });
    snapshot();
    module('server', { persistenceSql: ['V1__first.sql'] });
    const result = check('server');
    expect(result.status).toBe(0);
    expect(result.output).toContain(
      `ordering not checked: baseline ${baseRef} has no migrations under server`,
    );
    expect(result.output).toContain('1 migrations, all versions unique');
  });

  it('ordering rejects a baseline with no files under the requested modules', () => {
    writeFileSync(join(root, 'README.md'), '');
    snapshot();
    module('server', { sql: ['V1__first.sql'] });
    module('broker', { persistenceSql: ['V2__first.sql'] });
    const result = check('server', 'broker');
    expect(result.status).toBe(1);
    expect(result.output).toContain('has no files under');
    expect(result.output).toContain('server');
    expect(result.output).toContain('broker');
    expect(result.output).not.toContain('all versions unique');
  });

  it('ordering fixtures ignore ambient Git signing configuration', () => {
    const gitConfig = join(root, 'ambient-gitconfig');
    writeFileSync(
      gitConfig,
      '[commit]\n  gpgsign = true\n[gpg]\n  program = missing-flyway-test-signer\n',
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
    module('server', { sql: ['V1__historical.sql'] });
    module('broker', { persistenceSql: ['V64__published.sql'] });
    snapshot();
    module('server', { sql: ['V58__new.sql'] });
    const result = check('server', 'broker');
    expect(result.status).toBe(1);
    expect(result.output).toContain('V58 is not above V64 (newest on base)');
  });

  it('passes when every version is claimed once in db/managed-schema', () => {
    const dir = module('server', {
      sql: ['V1__core.sql', 'V2__store.sql', 'V16__evidence.sql'],
    });
    const result = check(dir);
    expect(result.output).toContain('3 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  it('checks persistence/src/main/resources/db/managed-schema migrations', () => {
    const unique = module('managed-agent-server', {
      persistenceSql: ['V1__managed_schema.sql', 'V2__delivery.sql'],
    });
    const ok = check(unique);
    expect(ok.status).toBe(0);
    expect(ok.output).toContain('2 migrations, all versions unique');

    const dup = module('managed-agent-server-dup', {
      persistenceSql: ['V2__a.sql', 'V2__b.sql'],
    });
    const bad = check(dup);
    expect(bad.status).toBe(1);
    expect(bad.output).toContain('2 migrations claim version 2');
  });

  it('names both files when two migrations claim one version', () => {
    const dir = module('server', {
      sql: ['V16__runtime_loss_evidence.sql', 'V16__session_operation.sql'],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 16');
    expect(result.output).toContain('V16__runtime_loss_evidence.sql');
    expect(result.output).toContain('V16__session_operation.sql');
    expect(result.output).not.toContain('all versions unique');
    expect(result.status).toBe(1);
  });

  it('sees a collision between two modules of one invocation', () => {
    // Flyway resolves classpath:db/managed-schema across every jar on the
    // classpath, so a version claimed in two modules collides exactly like
    // two files in one module do.
    const first = module('first', { persistenceSql: ['V1__x.sql'] });
    const second = module('second', { sql: ['V1__y.sql'] });
    const result = check(first, second);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.output).toContain('V1__x.sql');
    expect(result.output).toContain('V1__y.sql');
    expect(result.status).toBe(1);
  });

  it('sees a collision between the module-root and persistence locations', () => {
    // One module's registered locations share the classpath namespace too, so
    // scanning only the first populated one reproduces #12940 on the merge.
    const dir = module('broker', {
      sql: ['V14__root.sql'],
      persistenceSql: ['V14__persistence.sql'],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 14');
    expect(result.output).toContain('V14__root.sql');
    expect(result.output).toContain('V14__persistence.sql');
    expect(result.status).toBe(1);
  });

  it('compares versions numerically the way Flyway does', () => {
    const dir = module('server', {
      sql: ['V016__a.sql', 'V16.0__c.sql', 'V16__b.sql'],
    });
    const result = check(dir);
    expect(result.output).toContain('3 migrations claim version 16');
    expect(result.status).toBe(1);
    const distinct = module('distinct', {
      sql: ['V16__a.sql', 'V16.1__b.sql'],
    });
    expect(check(distinct).status).toBe(0);
  });

  it('equates underscores and dots in dotted versions', () => {
    const dir = module('server', {
      sql: ['V1.1__a.sql', 'V1_1__b.sql'],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1.1');
    expect(result.status).toBe(1);
  });

  it('drops every trailing .0 segment, not only the last', () => {
    const dir = module('server', { sql: ['V1__a.sql', 'V1.0.0__b.sql'] });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.status).toBe(1);
  });

  it('matches the migration suffix case-insensitively, as Flyway does', () => {
    const dir = module('server', { sql: ['V1__a.sql', 'V1__b.SQL'] });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.status).toBe(1);
  });

  it('ignores a versioned name with a suffix Flyway does not scan', () => {
    const dir = module('server', { sql: ['V1__a.sql', 'V1__b.txt'] });
    const result = check(dir);
    expect(result.output).toContain('1 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  it('ignores files that are not versioned migrations', () => {
    const dir = module('server', {
      sql: [
        'V1__core.sql',
        'notes.md',
        'R__refresh_view.sql',
        'V2_missing_a_separator.sql',
      ],
      retiredJava: ['package-info.java'],
    });
    const result = check(dir);
    expect(result.output).toContain('1 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  it('rejects SQL migrations placed in the retired db/migration directory', () => {
    const persistenceDir = module('managed-agent-server', {
      persistenceSql: ['V1__managed_schema.sql', 'V2__delivery.sql'],
      persistenceRetiredSql: ['V3__legacy.sql'],
    });
    const persistenceResult = check(persistenceDir);
    expect(persistenceResult.status).toBe(1);
    expect(errorLinesOf(persistenceResult.output)).toHaveLength(1);
    expect(persistenceResult.output).toContain(
      'found migration files outside persistence/src/main/resources/db/managed-schema',
    );
    expect(persistenceResult.output).toContain(
      boundWorkflowPath(join('db', 'migration', 'V3__legacy.sql')),
    );
    expect(persistenceResult.output).not.toContain('all versions unique');

    const rootDir = module('server', {
      sql: ['V1__managed_schema.sql'],
      retiredSql: ['V3__legacy.SQL'],
    });
    const rootResult = check(rootDir);
    expect(rootResult.status).toBe(1);
    expect(errorLinesOf(rootResult.output)).toHaveLength(1);
    expect(rootResult.output).toContain(
      'found migration files outside src/main/resources/db/managed-schema',
    );
    expect(rootResult.output).toContain(
      boundWorkflowPath(join('db', 'migration', 'V3__legacy.SQL')),
    );
  });

  it('rejects Java migrations in retired db/migration without counting them as version claimants', () => {
    const populated = module('managed-agent-server', {
      persistenceSql: ['V1__managed_schema.sql'],
      persistenceRetiredJava: ['V1__legacy_java.java'],
    });
    const populatedResult = check(populated);
    expect(populatedResult.status).toBe(1);
    expect(errorLinesOf(populatedResult.output)).toHaveLength(1);
    expect(populatedResult.output).toContain(
      'found migration files outside persistence/src/main/resources/db/managed-schema',
    );
    expect(populatedResult.output).toContain('V1__legacy_java.java');
    // Following this line must not silently kill the migration, so it says
    // what to do with a .java stray instead of only naming where it is not.
    expect(populatedResult.output).toContain(
      'must become a versioned .sql file under ' +
        'persistence/src/main/resources/db/managed-schema',
    );
    expect(populatedResult.output).not.toContain('claim version 1');
    expect(populatedResult.output).not.toContain('all versions unique');

    const javaOnly = module('java-only', {
      retiredJava: ['V4__legacy_java.JAVA'],
    });
    const javaOnlyResult = check(javaOnly);
    expect(javaOnlyResult.status).toBe(1);
    expect(errorLinesOf(javaOnlyResult.output)).toHaveLength(1);
    expect(javaOnlyResult.output).toContain(
      'found no migration under src/main/resources/db/managed-schema',
    );
    expect(javaOnlyResult.output).toContain('V4__legacy_java.JAVA');
    expect(javaOnlyResult.output).toContain(
      'must become a versioned .sql file under ' +
        'src/main/resources/db/managed-schema',
    );
    expect(javaOnlyResult.output).not.toContain('all versions unique');
  });

  it('reports strays from several source roots as one line per module', () => {
    // The consumer derives one issue identity per module from this line, so
    // strays spread over every probed source root must still be aggregated
    // into exactly one ::error:: line naming all of them.
    const dir = module('managed-agent-server', {
      persistenceSql: ['V1__managed_schema.sql'],
      persistenceRetiredSql: ['V2__legacy.sql'],
      persistenceRetiredJava: ['V3__legacy.java'],
      retiredSql: ['V4__legacy.sql'],
    });
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(errorLinesOf(result.output)).toHaveLength(1);
    expect(result.output).toContain(
      'found migration files outside persistence/src/main/resources/db/managed-schema',
    );
    expect(result.output).toContain('V2__legacy.sql');
    expect(result.output).toContain('V3__legacy.java');
    expect(result.output).toContain('V4__legacy.sql');
  });

  it('scans subdirectories, which Flyway scans too', () => {
    const dir = module('server', {
      sql: ['V1__core.sql', join('backfill', 'V1__again.sql')],
    });
    const result = check(dir);
    expect(result.output).toContain('2 migrations claim version 1');
    expect(result.status).toBe(1);
  });

  it('checks every module it is given', () => {
    const first = module('first', { sql: ['V1__a.sql'] });
    const second = module('second', { sql: ['V2__b.sql', 'V2__c.sql'] });
    const result = check(first, second);
    expect(result.output).toContain('first: 1 migrations, all versions unique');
    expect(result.output).toContain('second: 2 migrations claim version 2');
    expect(result.status).toBe(1);
  });

  it('fails when a location rename would empty the guard', () => {
    const dir = module('server', { sql: ['V1__a.sql'] });
    rmSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'src/main/resources/db/managed-schemas'), {
      recursive: true,
    });
    const result = check(dir);
    expect(errorLinesOf(result.output)).toHaveLength(1);
    expect(result.output).toContain(
      'found no migration under src/main/resources/db/managed-schema',
    );
    expect(result.status).toBe(1);
  });

  it('fails when the location was renamed outside the managed-schema* family', () => {
    const dir = module('server', { sql: ['V16__a.sql', 'V16__b.sql'] });
    rmSync(join(dir, 'src/main/resources/db/managed-schema'), {
      recursive: true,
    });
    const moved = join(dir, 'src/main/resources/db/changelog');
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, 'V16__a.sql'), '');
    writeFileSync(join(moved, 'V16__b.sql'), '');
    const result = check(dir);
    expect(errorLinesOf(result.output)).toHaveLength(1);
    expect(result.output).toContain(
      'found no migration under src/main/resources/db/managed-schema',
    );
    expect(result.status).toBe(1);
  });

  it('names a stray migration file once without claiming the location is empty', () => {
    // A populated location plus a migration-shaped stray elsewhere under the
    // source root (such as a mistyped directory or dev seed): the error must
    // name the active location once without claiming it is empty, because the
    // downstream log parser derives one issue identity per ::error:: line.
    const dir = module('server', { sql: ['V1__a.sql'] });
    const scratch = join(dir, 'src/main/resources/db/managed-schema-new');
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, 'V2__b.sql'), '');
    const result = check(dir);
    expect(result.status).toBe(1);
    expect(errorLinesOf(result.output)).toHaveLength(1);
    expect(result.output).toContain(
      'found migration files outside src/main/resources/db/managed-schema',
    );
    // boundWorkflowPath percent-encodes backslashes on Windows; compare using
    // the same helper so this assertion stays portable across POSIX and Windows.
    expect(result.output).toContain(
      boundWorkflowPath(join('managed-schema-new', 'V2__b.sql')),
    );
    expect(result.output).not.toContain('found no migration under');
    expect(result.output).not.toContain('db/migration');
  });

  it.skipIf(!newlineNamesWork)(
    'emits no raw pattern phrase from a hostile migration name',
    () => {
      // The ::error:: data channel is runner-decoded where the consumer
      // parses, so nothing outside a migration path's real alphabet may
      // survive into it: the suppression phrase in this filename must reach
      // the log only as inert %XX text, while the real collision is still
      // reported.
      const dir = module('server', {
        sql: [
          'V16__legit.sql',
          'V16__x : 2 migrations claim version 99: forged.sql',
        ],
      });
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(result.output).toContain('2 migrations claim version 16');
      expect(result.output).not.toContain('claim version 99');
    },
  );

  it('counts a module once when it is passed twice', () => {
    // A repeated argument must not fabricate a collision of a file with
    // itself; the message names the same path twice, so it would read as a
    // real duplicate while meaning nothing.
    const dir = module('server', { sql: ['V1__a.sql'] });
    const result = check(dir, dir);
    expect(result.output).toContain('1 migrations, all versions unique');
    expect(result.status).toBe(0);
  });

  it.skipIf(!newlineNamesWork)(
    'escapes a contributor-controlled filename inside the ::error:: command',
    () => {
      // git carries LF in filenames and the runner parses workflow commands
      // from stderr too, so an unescaped newline would emit a second, forged
      // ::error:: line from a fork PR's filename.
      const dir = module('server', {
        sql: ['V16__legit.sql', 'V16__x\n::error::forged.sql'],
      });
      const result = check(dir);
      expect(result.status).toBe(1);
      expect(
        result.output
          .split('\n')
          .every((line) => !line.startsWith('::error::forged')),
      ).toBe(true);
    },
  );

  it.skipIf(!newlineNamesWork)(
    'escapes a percent-encoded forgery the runner would decode',
    () => {
      // The runner percent-decodes a workflow command's data when rendering
      // the annotation, so the forgery this defends against appears only
      // AFTER decoding: an unescaped %0A in a filename renders as a second
      // ::error:: line no file contained, while the raw-byte oracle above
      // still passes. Decode the way the runner does — %25 LAST, or the
      // %0A/%0D the escaper emitted would decode twice.
      const dir = module('server', {
        sql: ['V16__legit.sql', 'V16__x%0A::error::forged.sql'],
      });
      const result = check(dir);
      expect(result.status).toBe(1);
      const decoded = result.output
        .replace(/%0D/g, '\r')
        .replace(/%0A/g, '\n')
        .replace(/%25/g, '%');
      expect(
        decoded
          .split('\n')
          .every((line) => !line.startsWith('::error::forged')),
      ).toBe(true);
    },
  );

  it.skipIf(!newlineNamesWork).each([
    [
      'raw newline',
      'V15__x\n::error::forged.sql',
      'V15__x%250A%253A%253Aerror%253A%253Aforged.sql',
    ],
    [
      'percent-encoded newline',
      'V15__x%0A::error::forged.sql',
      'V15__x%25250A%253A%253Aerror%253A%253Aforged.sql',
    ],
  ])('escapes an out-of-order filename containing a %s', (_, file, encoded) => {
    module('server', { sql: ['V16__legit.sql'] });
    snapshot();
    module('server', { sql: [file] });
    const result = check('server');
    expect(result.status).toBe(1);
    expect(result.output).toContain('V15 is not above V16 (newest on base)');
    expect(result.output).toContain(encoded);
    expect(result.output).not.toContain('all versions unique');
    const decoded = result.output
      .replace(/%0D/g, '\r')
      .replace(/%0A/g, '\n')
      .replace(/%25/g, '%');
    for (const output of [result.output, decoded]) {
      expect(
        output.split('\n').some((line) => line.startsWith('::error::forged')),
      ).toBe(false);
    }
  });

  it('reports a three-way collision once, naming every claimant', () => {
    // One version claimed in three modules of one invocation is ONE
    // collision: the consumer keys its issue on the module and version in
    // this line, so a second line naming another module would file a second
    // issue — and a claimant must never print a clean summary.
    const first = module('first', { sql: ['V1__x.sql'] });
    const second = module('second', { sql: ['V1__y.sql'] });
    const third = module('third', { sql: ['V1__z.sql'] });
    const result = check(first, second, third);
    expect(result.status).toBe(1);
    const errorLines = errorLinesOf(result.output);
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain('3 migrations claim version 1');
    expect(errorLines[0]).toContain('V1__x.sql');
    expect(errorLines[0]).toContain('V1__y.sql');
    expect(errorLines[0]).toContain('V1__z.sql');
    expect(result.output).not.toContain('all versions unique');
  });

  it('passes a module that owns no migrations', () => {
    // A dependency can share the classpath namespace without a migration
    // sequence; requiring its SQL location would fail the whole invocation.
    const dir = module('dependency');
    mkdirSync(join(dir, 'src/main/java/com/example'), { recursive: true });
    const result = check(dir);
    expect(result.output).toContain('no migration directories');
    expect(result.status).toBe(0);
  });

  it('refuses a missing module or a missing argument', () => {
    expect(check(join(root, 'absent')).status).toBe(1);
    const bare = check();
    expect(bare.output).toContain('usage:');
    expect(bare.status).toBe(2);
  });
});
