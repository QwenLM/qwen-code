/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BASELINE_FILENAME,
  BREAKING_RESET_LABEL,
  checkImmutableManagedSchema,
} from '../check-immutable-managed-schema.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const script = join(repoRoot, 'scripts/check-immutable-managed-schema.js');
const SCHEMA_DIR =
  'packages/managed-agent-server/persistence/src/main/resources/db/managed-schema';

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-immutable-managed-schema-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function populate(name, files) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function runCli(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.stdout + result.stderr,
  };
}

const newlineNamesWork = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'immutable-schema-name-probe-'));
  try {
    writeFileSync(join(probe, 'a\nb:c'), '');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

describe('check-immutable-managed-schema', () => {
  it('passes when all shipped migrations are byte-identical and allows new incremental migrations', () => {
    const base = populate('base', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT PRIMARY KEY);\n',
      'V2__add_col.sql': 'ALTER TABLE t1 ADD COLUMN name VARCHAR(64);\n',
    });
    const head = populate('head', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT PRIMARY KEY);\n',
      'V2__add_col.sql': 'ALTER TABLE t1 ADD COLUMN name VARCHAR(64);\n',
      'V3__next_step.sql': 'ALTER TABLE t1 ADD COLUMN tag VARCHAR(64);\n',
    });

    const result = runCli(base, head);
    expect(result.status).toBe(0);
    expect(result.output).toContain(
      '2 shipped managed-schema migrations unchanged',
    );
    expect(result.stderr).toBe('');
  });

  it('fails closed when V1__managed_schema.sql is edited in place, including comment-only edits', () => {
    const base = populate('base', {
      [BASELINE_FILENAME]: '-- header\nCREATE TABLE t1 (id BIGINT);\n',
    });
    const head = populate('head', {
      [BASELINE_FILENAME]: '-- header edited\nCREATE TABLE t1 (id BIGINT);\n',
    });

    const result = runCli(base, head);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`::error::${BASELINE_FILENAME}:`);
    expect(result.stderr).toContain('modified in place');
    expect(result.stderr).toContain(BREAKING_RESET_LABEL);
  });

  it('fails closed when an already-shipped V2+ incremental migration is modified or removed', () => {
    const base = populate('base', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'V2__delivery.sql': 'ALTER TABLE t1 ADD COLUMN a INT;\n',
      'V3__alias.sql': 'ALTER TABLE t1 ADD COLUMN b INT;\n',
    });
    const head = populate('head', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'V2__delivery.sql': 'ALTER TABLE t1 ADD COLUMN a BIGINT;\n',
    });

    const result = runCli(base, head);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error::V2__delivery.sql:');
    expect(result.stderr).toContain('modified in place');
    expect(result.stderr).toContain('::error::V3__alias.sql:');
    expect(result.stderr).toContain('removed or renamed');
  });

  it('tracks nested subdirectory migrations and ignores non-migration files', () => {
    const base = populate('base', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'nested/V2__sub.sql': 'SELECT 1;\n',
      'README.md': 'old note\n',
      'R__repeatable.sql': 'CREATE VIEW v1 AS SELECT 1;\n',
    });
    const headOk = populate('head-ok', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'nested/V2__sub.sql': 'SELECT 1;\n',
      'README.md': 'updated note\n',
      'R__repeatable.sql': 'CREATE VIEW v1 AS SELECT 2;\n',
    });
    expect(runCli(base, headOk).status).toBe(0);

    const headChanged = populate('head-changed', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'nested/V2__sub.sql': 'SELECT 2;\n',
    });
    const bad = runCli(base, headChanged);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('::error::nested/V2__sub.sql:');
  });

  it('detects filename case renames consistently across filesystems', () => {
    const base = populate('base', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'V2__mixed.sql': 'SELECT 1;\n',
    });
    const head = populate('head', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'V2__mixed.SQL': 'SELECT 1;\n',
    });
    const res = checkImmutableManagedSchema(base, head);
    expect(res.status).toBe('changed');
    expect(res.removed).toEqual(['V2__mixed.sql']);
  });

  it('downgrades modified/removed migrations to warnings when --allow-breaking-reset is passed', () => {
    const base = populate('base', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      'V2__old.sql': 'SELECT 1;\n',
    });
    const head = populate('head', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT, extra INT);\n',
    });

    const result = runCli('--allow-breaking-reset', base, head);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`::warning::${BASELINE_FILENAME}:`);
    expect(result.stdout).toContain('::warning::V2__old.sql:');
    expect(result.stdout).toContain(BREAKING_RESET_LABEL);
  });

  it('exits 2 on missing directories or missing V1 baseline and refuses --allow-breaking-reset', () => {
    const valid = populate('valid', {
      [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
    });
    const noV1 = populate('no-v1', {
      'V2__only.sql': 'SELECT 1;\n',
    });

    for (const args of [
      [join(root, 'missing-base'), valid],
      ['--allow-breaking-reset', join(root, 'missing-base'), valid],
      [valid, join(root, 'missing-head')],
      ['--allow-breaking-reset', valid, join(root, 'missing-head')],
      [noV1, valid],
      ['--allow-breaking-reset', noV1, valid],
      [valid, noV1],
      ['--allow-breaking-reset', valid, noV1],
      ['--unknown-flag', valid, valid],
      [valid],
    ]) {
      const res = runCli(...args);
      expect(res.status, `args=${args.join(' ')}`).toBe(2);
    }
  });

  it.skipIf(!newlineNamesWork)(
    'escapes hostile filenames so runner-decoded output cannot forge workflow commands',
    () => {
      const base = populate('base', {
        [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
        'V2__x\n::error::forged.sql': 'SELECT 1;\n',
        'V3__x%0A::error::forged2.sql': 'SELECT 1;\n',
      });
      const head = populate('head', {
        [BASELINE_FILENAME]: 'CREATE TABLE t1 (id BIGINT);\n',
      });

      const result = runCli(base, head);
      expect(result.status).toBe(1);
      const decoded = result.output
        .replace(/%0D/g, '\r')
        .replace(/%0A/g, '\n')
        .replace(/%25/g, '%');
      expect(
        decoded
          .split('\n')
          .every(
            (line) =>
              !line.startsWith('::error::forged') &&
              !line.startsWith('::error::forged2'),
          ),
      ).toBe(true);
    },
  );
});

describe('ci.yml managed-schema immutability gate wiring', () => {
  const ci = parse(
    readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8'),
  );
  const lintJob = ci.jobs.lint_and_static;
  const stepName = 'Check managed-schema migrations are immutable';
  const step = lintJob.steps.find((item) => item.name === stepName);

  it('wires the gate into lint_and_static before pnpm install and Fetch incremental lint history', () => {
    expect(step).toBeDefined();
    const names = lintJob.steps.map((item) => item.name);
    const idx = names.indexOf(stepName);
    expect(idx).toBeGreaterThan(
      names.indexOf('Check Flyway migration versions are unique'),
    );
    expect(idx).toBeLessThan(
      names.indexOf('Check the API contract version advances'),
    );
    expect(idx).toBeLessThan(
      lintJob.steps.findIndex((item) => item.run?.includes('pnpm install')),
    );
    expect(idx).toBeLessThan(names.indexOf('Fetch incremental lint history'));
    expect(step.if).toBe(
      "${{ needs.classify_pr.outputs.skip_ci != 'true' && github.event_name == 'pull_request' && steps.ci_profile.outputs.ci_profile != 'docs_only' }}",
    );
    expect(step.env).toEqual({
      BASE_REF: '${{ github.event.pull_request.base.ref }}',
      BASE_TIP_SHA: '${{ needs.classify_pr.outputs.merge_base_tip_sha }}',
      GH_TOKEN: '${{ github.token }}',
      REPO: '${{ github.repository }}',
      PR_NUMBER: '${{ github.event.pull_request.number }}',
    });
    expect(step.run).toContain('scripts/check-immutable-managed-schema.js');
    expect(step.run).toContain('--filter=blob:none');
  });

  it.skipIf(process.platform === 'win32')(
    'enforces immutability, skips gh when unchanged, fails closed on API error, and honors breaking-managed-schema-reset',
    () => {
      const work = join(root, 'repo');
      mkdirSync(join(work, SCHEMA_DIR), { recursive: true });
      const git = (...args) => {
        const r = spawnSync('git', args, { cwd: work, encoding: 'utf8' });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.trim();
      };
      git('init');
      git('config', 'user.email', 'ci@example.com');
      git('config', 'user.name', 'CI');
      writeFileSync(
        join(work, SCHEMA_DIR, BASELINE_FILENAME),
        'CREATE TABLE t1 (id BIGINT);\n',
      );
      writeFileSync(
        join(work, SCHEMA_DIR, 'V2__shipped.sql'),
        'ALTER TABLE t1 ADD COLUMN a INT;\n',
      );
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      symlinkSync(join(repoRoot, 'scripts'), join(work, 'scripts'), 'dir');

      const bin = join(root, 'bin');
      mkdirSync(bin, { recursive: true });
      const ghCalled = join(root, 'gh-called');
      const runStep = (ghBody) => {
        rmSync(ghCalled, { force: true });
        writeFileSync(
          join(bin, 'gh'),
          `#!/usr/bin/env bash\ntouch "${ghCalled}"\n${ghBody}\n`,
        );
        chmodSync(join(bin, 'gh'), 0o755);
        return spawnSync('bash', ['-euo', 'pipefail', '-c', step.run], {
          cwd: work,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: root,
            BASE_REF: 'main',
            BASE_TIP_SHA: baseSha,
            GH_TOKEN: 'test-token',
            REPO: 'QwenLM/qwen-code',
            PR_NUMBER: '42',
          },
        });
      };

      // 1. Adding a new incremental migration passes without invoking gh.
      writeFileSync(
        join(work, SCHEMA_DIR, 'V3__new.sql'),
        'ALTER TABLE t1 ADD COLUMN b INT;\n',
      );
      const added = runStep('exit 99');
      expect(added.status, added.stderr).toBe(0);
      expect(added.stdout).toContain(
        '2 shipped managed-schema migrations unchanged',
      );
      expect(existsSync(ghCalled)).toBe(false);

      // 2. Editing V1 in place without the label fails closed with ::error::.
      writeFileSync(
        join(work, SCHEMA_DIR, BASELINE_FILENAME),
        'CREATE TABLE t1 (id BIGINT, modified INT);\n',
      );
      const noLabel = runStep("echo 'false'");
      expect(noLabel.status).toBe(1);
      expect(existsSync(ghCalled)).toBe(true);
      expect(noLabel.stderr).toContain(`::error::${BASELINE_FILENAME}:`);

      // 3. gh API failure fails closed with ::error::.
      const apiErr = runStep('echo "rate limited" >&2; exit 1');
      expect(apiErr.status).toBe(1);
      expect(apiErr.stderr).toContain(`::error::${BASELINE_FILENAME}:`);
      expect(apiErr.stdout).toContain('failing closed');

      // 4. Maintainer breaking-managed-schema-reset label allows with ::warning:: and zero ::error::.
      const labeled = runStep("echo 'true'");
      expect(labeled.status, labeled.stderr).toBe(0);
      expect(labeled.stdout).toContain(`::warning::${BASELINE_FILENAME}:`);
      expect(labeled.stdout + labeled.stderr).not.toContain('::error::');

      // 5. Deleting the entire head schema dir returns exit 2 and cannot be waived by the label.
      rmSync(join(work, SCHEMA_DIR), { recursive: true, force: true });
      const missingHead = runStep("echo 'true'");
      expect(missingHead.status).toBe(2);
      expect(existsSync(ghCalled)).toBe(false);
    },
  );
});
