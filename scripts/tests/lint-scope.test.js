/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getLintScope } from '../lint-scope.js';
import {
  getLinters,
  PRETTIER_CACHE_LOCATION,
  prettierWorkers,
  shellcheckJobs,
} from '../lint.js';

const lintScript = fileURLToPath(new URL('../lint.js', import.meta.url));
let root;
let repo;
let baseSha;
const git = (...args) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const put = (name, content = 'export const value = 1;\n') => {
  const file = join(repo, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const commit = () => {
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  return git('rev-parse', 'HEAD');
};
const scope = () => getLintScope({ cwd: repo, baseSha });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'incremental-lint-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  put('unchanged.ts');
  baseSha = commit();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')(
  'incremental lint selection',
  () => {
    it('keeps default full scans and falls back for missing or invalid history', async () => {
      expect((await getLintScope({ cwd: repo, baseSha: '' })).full).toBe(true);
      expect(
        (await getLintScope({ cwd: repo, baseSha: 'f'.repeat(40) })).full,
      ).toBe(true);
      expect(
        (await getLintScope({ cwd: repo, baseSha: 'HEAD; touch injected' }))
          .full,
      ).toBe(true);
      expect(existsSync(join(repo, 'injected'))).toBe(false);
      git('checkout', '--orphan', 'unrelated');
      put('other.ts');
      commit();
      expect((await scope()).full).toBe(true);
    });

    it('diffs from the merge base rather than the moving target branch tip', async () => {
      git('checkout', '-qb', 'target');
      put('target-only.ts');
      baseSha = commit();
      git('checkout', '-qb', 'pr', 'HEAD~1');
      put('pr-only.ts');
      commit();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint).toEqual(['pr-only.ts']);
      expect(result.prettier).toEqual(['pr-only.ts']);
    });

    it('selects the .mts and .cts files the full lane lints', async () => {
      // `lint:ci` runs `eslint . --ext .ts,.tsx`, and flat-config `--ext` is
      // additive to the config's own `files` scope, which typescript-eslint
      // opens to *.mts/*.cts. Selecting only .ts/.tsx here would report green
      // without ever opening a changed .mts file.
      put('changed.mts');
      put('changed.cts');
      commit();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint.sort()).toEqual(['changed.cts', 'changed.mts']);
    });

    it('uses existing rename destinations and preserves spaced, newline and shell-special paths', async () => {
      put('old.ts');
      put('deleted.yaml', 'name: removed\n');
      baseSha = commit();
      renameSync(join(repo, 'old.ts'), join(repo, 'renamed file.ts'));
      rmSync(join(repo, 'deleted.yaml'));
      const special =
        process.platform === 'win32'
          ? 'space file.ts'
          : 'line\nbreak $(touch injected).ts';
      put(special);
      commit();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint.sort()).toEqual([special, 'renamed file.ts'].sort());
      expect(result.yamllint).toEqual([]);
      expect(existsSync(join(repo, 'injected'))).toBe(false);
    });

    it.each([
      'eslint-rules/no-core-root-barrel-import.js',
      'eslint.legacy-core-barrel-imports.mjs',
      '.oxlintrc.json',
      'nested/.gitignore',
      '.prettierignore',
      'nested/.prettierrc.json',
      'packages/core/package.json',
      'pnpm-lock.yaml',
      'tsconfig.json',
      '.shellcheckrc',
      '.yamllint.yml',
      '.github/actionlint.yaml',
      'scripts/lint-scope.js',
    ])(
      'runs full checks when %s changes, is deleted, or is renamed',
      async (name) => {
        put(name, '{}\n');
        const withConfig = commit();
        expect((await scope()).full).toBe(true);
        baseSha = withConfig;
        renameSync(join(repo, name), join(repo, 'ordinary.txt'));
        commit();
        expect((await scope()).full).toBe(true);
      },
    );

    it('runs actionlint across workflows after deletions or local action changes', async () => {
      put('.github/workflows/callee.yml', 'name: callee\n');
      baseSha = commit();
      rmSync(join(repo, '.github/workflows/callee.yml'));
      commit();
      expect(await scope()).toMatchObject({
        full: false,
        actionlint: true,
        yamllint: [],
      });
      baseSha = git('rev-parse', 'HEAD');
      put('.github/actions/local/index.js');
      commit();
      expect((await scope()).actionlint).toBe(true);
    });

    it.skipIf(process.platform === 'win32')(
      'selects shell and YAML lanes for changed scripts and configuration data',
      async () => {
        put('bin/space script', '#!/bin/sh\necho hello\n');
        put('not-a-script.sh', 'plain text\n');
        put(
          'integration-tests/terminal-bench/task.sh',
          '#!/bin/sh\necho hello\n',
        );
        put('settings.yaml', 'name: test\n');
        commit();
        expect(await scope()).toMatchObject({
          full: false,
          shellcheck: true,
          yamllint: ['settings.yaml'],
          actionlint: false,
        });
      },
    );

    it('selects from commits and trees even when a blob is missing', async () => {
      // The PR lane may leave a blobless checkout behind (Report test growth
      // fetches the merge base with --filter=blob:none). Selection must never
      // need file content: this deletes the changed file's blob object, so any
      // command that reads it would fail instead of narrowing the scope.
      put('changed.ts');
      commit();
      const blob = git('rev-parse', 'HEAD:changed.ts');
      rmSync(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
      expect(() => git('show', 'HEAD:changed.ts')).toThrow();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint).toEqual(['changed.ts']);
    });

    it('does not extend the shell lane to paths that lane excludes', async () => {
      // The full lane greps terminal-bench out of its candidates, but the
      // escalation arm was evaluated over every changed path, so a PR whose
      // only shell change lived there still staged a whole-repository
      // ShellCheck for a file the lane would never read.
      put(
        'integration-tests/terminal-bench/task.sh',
        '#!/bin/sh\necho hello\n',
      );
      commit();
      expect(await scope()).toMatchObject({ full: false, shellcheck: false });
    });

    it('does not stage the shell lane for the vendored Gradle wrapper', async () => {
      // The lane excludes the stock Gradle wrapper so it stays byte-identical
      // to the vendor's; a wrapper-only change must not pay for a
      // whole-repository ShellCheck that never reads the file.
      put('packages/mobile-shell/gradlew', '#!/bin/sh\necho hi\n');
      commit();
      expect(await scope()).toMatchObject({ full: false, shellcheck: false });
    });

    it('does not stage the shell lane for a dotted-directory extensionless path', async () => {
      // The lane's anchored candidate regex rejects a path with a dot that
      // lacks a .sh/.zsh/.bash suffix (e.g. `tools/v1.0/tool`), so the
      // scope helper must not stage the lane for it either — the unanchored
      // mirror and the basename-based extensionless arm both used to.
      put('tools/v1.0/tool', '#!/bin/sh\necho hi\n');
      commit();
      expect(await scope()).toMatchObject({ full: false, shellcheck: false });
    });

    it('rechecks unchanged entry scripts when a sourced helper changes or is deleted', async () => {
      put('entry.sh', '#!/bin/sh\n. ./helper\n');
      put('helper', 'value=old\n');
      baseSha = commit();
      put('helper', 'value=new\n');
      commit();
      expect((await scope()).shellcheck).toBe(true);
      rmSync(join(repo, 'helper'));
      commit();
      expect((await scope()).shellcheck).toBe(true);
    });

    it('does not stage the shell lane for unsourced extensionless non-shell files', async () => {
      put(
        'entry.sh',
        `#!/bin/sh
# source ./Dockerfile
echo source LICENSE
find . -name Makefile
source ./real.sh Dockerfile
printf '%s\\n' 'Setup (optional) source ./Dockerfile before continuing'
`,
      );
      put('Dockerfile', 'FROM node:22\n');
      put('LICENSE', 'Apache-2.0\n');
      put('Makefile', 'all:\n\techo ok\n');
      put('vendor/tool', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
      baseSha = commit();

      put('Dockerfile', 'FROM node:22-slim\n');
      put('LICENSE', 'Apache-2.0 updated\n');
      put('Makefile', 'all:\n\techo done\n');
      put('vendor/tool', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x02]));
      commit();

      expect(await scope()).toMatchObject({ full: false, shellcheck: false });
    });

    it('detects env-shebang extensionless shell scripts even when file(1) reports text/plain', async () => {
      put(
        'distribution/bin/bootstrap',
        '#!/usr/bin/env sh\nset -eu\necho hi\n',
      );
      commit();
      expect(await scope()).toMatchObject({ full: false, shellcheck: true });
    });

    it.each([
      [
        'indented dot source',
        'entry.sh',
        '#!/bin/sh\nif true; then\n  . ./helper\nfi\n',
      ],
      [
        'dirname-prefixed source',
        'scripts/entry.sh',
        '#!/usr/bin/env bash\nsource "$(dirname "$0")/helper"\n',
      ],
      [
        'shellcheck source directive',
        'entry.sh',
        '#!/bin/sh\n# shellcheck source=./helper\n. "$DYNAMIC"\n',
      ],
      [
        'dot-free shebang entrypoint',
        'bin/entry',
        '#!/usr/bin/env sh\nfoo && source "${DIR}/helper" arg1\n',
      ],
      [
        'case-arm source',
        'entry.sh',
        '#!/bin/sh\ncase "$1" in prod) . ./helper ;; esac\n',
      ],
      [
        'indented case-arm source',
        'entry.sh',
        '#!/bin/sh\ncase "$1" in\n  prod | stage) . ./helper ;;\nesac\n',
      ],
    ])(
      'escalates when an extensionless helper is referenced via %s',
      async (_, entryPath, entryContent) => {
        put(entryPath, entryContent);
        put('sub/helper', 'value=old\n');
        baseSha = commit();
        put('sub/helper', 'value=new\n');
        commit();
        expect(await scope()).toMatchObject({ full: false, shellcheck: true });
      },
    );

    it('keeps deleted extensionless paths as a shell fail-safe even when unsourced', async () => {
      put('legacy', 'value=1\n');
      baseSha = commit();
      rmSync(join(repo, 'legacy'));
      commit();
      expect(await scope()).toMatchObject({ full: false, shellcheck: true });
    });

    it('rejects shallow alternate ancestry when merge base is older than baseSha', async () => {
      const olderBase = baseSha;
      put('main.ts');
      baseSha = commit();
      git('checkout', '-qb', 'side', baseSha);
      put('side.ts');
      commit();
      git('checkout', '-qb', 'pr', olderBase);
      put('pr.ts');
      const firstParent = commit();
      git('merge', '--no-ff', '-qm', 'merge', 'side');
      const clone = join(root, 'shallow');
      execFileSync('git', [
        'clone',
        '-q',
        '--depth=2',
        pathToFileURL(repo).href,
        clone,
      ]);
      execFileSync('git', ['fetch', '-q', '--depth=2', 'origin', firstParent], {
        cwd: clone,
      });
      execFileSync('git', ['fetch', '-q', '--depth=2', 'origin', baseSha], {
        cwd: clone,
      });
      expect(
        execFileSync('git', ['merge-base', baseSha, 'HEAD'], {
          cwd: clone,
          encoding: 'utf8',
        }).trim(),
      ).toBe(olderBase);
      const result = await getLintScope({ cwd: clone, baseSha });
      expect(result.full).toBe(true);
      expect(result.reason).toContain('Shallow history above the merge base');
      execFileSync('git', ['fetch', '-q', '--depth=3', 'origin', 'HEAD'], {
        cwd: clone,
      });
      expect((await getLintScope({ cwd: clone, baseSha })).full).toBe(false);
    });

    it('stays incremental when baseSha is already merged into HEAD despite shallow older ancestry', async () => {
      const olderBase = baseSha;
      put('main-1.ts');
      commit();
      put('main-2.ts');
      commit();
      put('main-3.ts');
      baseSha = commit();
      git('checkout', '-qb', 'pr', olderBase);
      put('pr.ts');
      commit();
      git('merge', '--no-ff', '-qm', 'merge-base-tip', baseSha);
      const clone = join(root, 'shallow');
      execFileSync('git', [
        'clone',
        '-q',
        '--depth=2',
        pathToFileURL(repo).href,
        clone,
      ]);
      execFileSync('git', ['fetch', '-q', '--depth=1', 'origin', baseSha], {
        cwd: clone,
      });
      expect(
        execFileSync('git', ['merge-base', baseSha, 'HEAD'], {
          cwd: clone,
          encoding: 'utf8',
        }).trim(),
      ).toBe(baseSha);
      const shallow = readFileSync(join(clone, '.git', 'shallow'), 'utf8')
        .trim()
        .split('\n');
      const aboveBase = new Set(
        execFileSync('git', ['rev-list', `${baseSha}..HEAD`], {
          cwd: clone,
          encoding: 'utf8',
        })
          .trim()
          .split('\n'),
      );
      expect(shallow.some((sha) => aboveBase.has(sha))).toBe(true);
      expect(await getLintScope({ cwd: clone, baseSha })).toMatchObject({
        full: false,
        eslint: ['pr.ts'],
        prettier: ['pr.ts'],
      });
    });

    it('falls back when a shallow checkout cannot reach the base', async () => {
      put('change.ts');
      commit();
      const clone = join(root, 'shallow');
      execFileSync('git', [
        'clone',
        '-q',
        '--depth=1',
        pathToFileURL(repo).href,
        clone,
      ]);
      expect((await getLintScope({ cwd: clone, baseSha })).full).toBe(true);
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'incremental lint subprocesses',
  () => {
    // A PATH the child can actually run on, with the ambient yamllint removed:
    // the mock bin, then a fixture bin mirroring every system executable except
    // `yamllint*`. The installers need the real coreutils and tar, so dropping
    // the system directories outright would fail the child — but leaving them
    // in would let the pool's own yamllint (in both /usr/local/bin and
    // /usr/bin on the ECS images) satisfy `command -v` and hide the installer
    // this case exists to observe. HOME is pinned to a fixture with no
    // `.local/bin`, so the entry the child appends on Linux cannot supply one
    // either.
    const hermeticEnv = () => {
      const home = join(root, 'home');
      const bin = join(home, 'strict-bin');
      mkdirSync(bin, { recursive: true });
      for (const directory of [
        '/bin',
        '/sbin',
        '/usr/bin',
        '/usr/sbin',
        '/usr/local/bin',
        '/usr/local/sbin',
      ]) {
        if (!existsSync(directory)) continue;
        for (const name of readdirSync(directory)) {
          if (name.startsWith('yamllint')) continue;
          const link = join(bin, name);
          if (existsSync(link)) continue;
          try {
            symlinkSync(join(directory, name), link);
          } catch {
            // A non-symlinkable entry (an existing name, a broken link) is not
            // needed by the child.
          }
        }
      }
      for (const [name, command] of [
        ['node', process.execPath],
        ['env', 'command -v env'],
        ['git', 'command -v git'],
      ]) {
        const link = join(bin, name);
        rmSync(link, { force: true });
        symlinkSync(
          command.startsWith('/')
            ? command
            : execFileSync('sh', ['-c', command], { encoding: 'utf8' }).trim(),
          link,
        );
      }
      return {
        HOME: home,
        PATH: [join(repo, 'node_modules', '.bin'), bin].join(':'),
      };
    };

    const run = (lanes, fail = '', script = lintScript, options = {}) => {
      const { env: envOverrides = {}, omit = [], extra = [] } = options;
      const bin = join(repo, 'node_modules', '.bin');
      const log = join(root, 'calls.jsonl');
      mkdirSync(bin, { recursive: true });
      for (const name of [
        'eslint',
        'oxlint',
        'prettier',
        'shellcheck',
        'yamllint',
        'actionlint',
        'npm',
        ...extra,
      ]) {
        if (omit.includes(name)) continue;
        const file = join(bin, name);
        writeFileSync(
          file,
          `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.LINT_LOG, JSON.stringify({name:${JSON.stringify(name)},args:process.argv.slice(2)})+'\\n');\nif (${JSON.stringify(name)} === 'shellcheck') console.log('test.sh:1:1: note: diagnostic');\nprocess.exit(${JSON.stringify(name)} === process.env.FAIL_LINTER ? 7 : 0);\n`,
        );
        chmodSync(file, 0o755);
      }
      const result = spawnSync(
        process.execPath,
        [script, ...lanes.map((lane) => `--${lane}`)],
        {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            // Pin the environment-derived linter temp directory into the
            // fixture. `setupLinters` starts with rmSync(TEMP_DIR), and
            // getLinterTempDir() keys on RUNNER_TEMP plus GITHUB_RUN_ID, so an
            // unpinned child deletes the ambient runner directory.
            RUNNER_TEMP: repo,
            GITHUB_RUN_ID: '1',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_JOB: 'lint-scope-test',
            LINT_BASE_SHA: baseSha,
            LINT_LOG: log,
            FAIL_LINTER: fail,
            ...envOverrides,
          },
        },
      );
      return {
        ...result,
        calls: existsSync(log)
          ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
          : [],
      };
    };

    it('groups Prettier by the nearest directory that carries a config', () => {
      put('nested/.prettierrc.json', '{"semi":false}\n');
      baseSha = commit();
      put('root-file.ts');
      put('deep/below-file.ts');
      put('nested/close-file.ts');
      commit();
      const result = run(['prettier']);
      expect(result.status, result.stderr).toBe(0);
      const groups = result.calls
        .filter(({ name }) => name === 'prettier')
        .map(({ args }) => args.slice(5).sort());
      // `deep/` carries no config of its own, so it joins the root group; the
      // nested directory must stay separate or its config stops loading.
      expect(groups).toHaveLength(2);
      expect(groups.flat().sort()).toEqual(
        ['./deep/below-file.ts', './close-file.ts', './root-file.ts'].sort(),
      );
      expect(
        groups.some(
          (targets) => targets.length === 1 && targets[0] === './close-file.ts',
        ),
      ).toBe(true);
    });

    it('groups a package by its own .gitignore', () => {
      // 26 tracked -gitignore files are nested in this repository and no
      // prettier config is, so this arm is the one that actually decides a
      // non-root group. The experimental CLI does not read a nested .gitignore
      // from a cwd above it.
      put('packages/core/.gitignore', 'dist\n');
      baseSha = commit();
      put('root-file.ts');
      put('packages/core/changed.ts');
      commit();
      const result = run(['prettier']);
      expect(result.status, result.stderr).toBe(0);
      const groups = result.calls
        .filter(({ name }) => name === 'prettier')
        .map(({ args }) => args.slice(5).sort());
      expect(groups).toHaveLength(2);
      expect(groups.flat().sort()).toEqual(
        ['./changed.ts', './root-file.ts'].sort(),
      );
    });

    it('checks every target when a group spans more than one batch', () => {
      const files = Array.from(
        { length: 51 },
        (_, index) => `file-${String(index).padStart(2, '0')}.ts`,
      );
      for (const name of files) put(name);
      commit();
      const result = run(['prettier']);
      expect(result.status, result.stderr).toBe(0);
      const calls = result.calls.filter(({ name }) => name === 'prettier');
      // 51 targets at the root group means two spawns of at most 50; the union
      // must be the whole selection, or a stride/slice edit silently skips
      // files while the lane still exits 0.
      expect(calls).toHaveLength(2);
      expect(calls.every(({ args }) => args.length - 5 <= 50)).toBe(true);
      expect(calls.flatMap(({ args }) => args.slice(5)).sort()).toEqual(
        files.map((name) => `./${name}`).sort(),
      );
    });

    it('passes whole filenames as arguments and keeps each lane’s flags', () => {
      const special = '-space [x] $(touch injected).ts';
      put(special);
      put('shell script.sh', '#!/bin/sh\necho hello\n');
      put('config space.yml', 'name: test\n');
      put('.github/actions/local/action.yml', 'name: local\n');
      commit();
      const result = run(['eslint', 'prettier', 'yamllint', 'actionlint']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.find(({ name }) => name === 'eslint').args).toEqual([
        '--ext',
        '.ts,.tsx',
        '--max-warnings',
        '0',
        '--no-warn-ignored',
        '--concurrency',
        'auto',
        '--',
        `./${special}`,
      ]);
      // No directory here carries a Prettier config, so every target belongs
      // to the root group and one spawn checks all of them.
      const prettierCalls = result.calls
        .filter(({ name }) => name === 'prettier')
        .map(({ args }) => args);
      expect(prettierCalls).toHaveLength(1);
      expect(prettierCalls[0].slice(0, 5)).toEqual([
        '--experimental-cli',
        '--check',
        '--ignore-unknown',
        '--parallel-workers',
        String(prettierWorkers()),
      ]);
      expect(prettierCalls[0].slice(5).sort()).toEqual(
        [
          `./${special}`,
          './config space.yml',
          './.github/actions/local/action.yml',
        ].sort(),
      );
      expect(result.calls.find(({ name }) => name === 'yamllint').args).toEqual(
        [
          '--format',
          'github',
          '--',
          './.github/actions/local/action.yml',
          './config space.yml',
        ],
      );
      expect(
        result.calls.find(({ name }) => name === 'actionlint').args,
      ).not.toContain('./.github/actions/local/action.yml');
      expect(existsSync(join(repo, 'injected'))).toBe(false);
    });

    it('skips oxlint in the incremental eslint lane when .oxlintrc.json is absent', () => {
      put('changed.ts');
      commit();
      const result = run(['eslint']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.map(({ name }) => name)).toEqual(['eslint']);
    });

    it('runs oxlint before eslint in the incremental lane when .oxlintrc.json exists', () => {
      // `.oxlintrc.json` in the diff triggers a full scan, so it must live in
      // the base commit for the incremental lane to run at all.
      put('.oxlintrc.json', '{}\n');
      baseSha = commit();
      put('changed.ts');
      // A non-JS sibling keeps the oxlint target assertion load-bearing:
      // oxlint must stay on the eslint scope, not the wider prettier scope.
      put('README.md', '# change\n');
      commit();
      const result = run(['eslint']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.map(({ name }) => name)).toEqual([
        'oxlint',
        'eslint',
      ]);
      expect(result.calls.find(({ name }) => name === 'oxlint').args).toEqual([
        '--deny-warnings',
        '--no-error-on-unmatched-pattern',
        '--',
        './changed.ts',
      ]);
    });

    it('fails the incremental lane when oxlint reports an error', () => {
      // `.oxlintrc.json` in the diff triggers a full scan, so it must stay in
      // the base commit for the incremental lane to run at all.
      put('.oxlintrc.json', '{}\n');
      baseSha = commit();
      put('changed.ts');
      commit();
      const result = run(['eslint'], 'oxlint');
      expect(result.status).toBe(1);
      // runChangedFiles exits after the failing oxlint spawn, so eslint never
      // runs; a trailing eslint entry would mean the failure was ignored.
      expect(result.calls.map(({ name }) => name)).toEqual(['oxlint']);
    });

    it.each(['eslint', 'prettier', 'yamllint', 'actionlint'])(
      'fails when %s reports an error',
      (lane) => {
        put('changed.ts');
        put('changed.sh', '#!/bin/sh\necho hello\n');
        put('.github/workflows/changed.yml', 'name: test\n');
        commit();
        const result = run([lane], lane);
        expect(result.status).toBe(1);
        // No fixture directory carries a Prettier config, so every lane is a
        // single invocation; accumulate-across-groups is covered by
        // 'reports every failing Prettier config group in one run'.
        expect(result.calls.map(({ name }) => name)).toEqual([lane]);
      },
    );

    it.each(['direct', 'symlinked', 'file-symlinked', 'preserved-symlinked'])(
      'runs GitHub-only lanes without installed Node dependencies (%s entry)',
      (entry) => {
        const isolated = join(root, 'isolated');
        mkdirSync(isolated);
        writeFileSync(join(isolated, 'package.json'), '{"type":"module"}');
        copyFileSync(lintScript, join(isolated, 'lint.js'));
        copyFileSync(
          join(dirname(lintScript), 'lint-scope.js'),
          join(isolated, 'lint-scope.js'),
        );
        mkdirSync(join(isolated, 'lib'));
        copyFileSync(
          join(dirname(lintScript), 'lib', 'entry-point.js'),
          join(isolated, 'lib', 'entry-point.js'),
        );
        put('workflow.yml', 'name: test\n');
        commit();
        let scriptDirectory = isolated;
        if (entry === 'symlinked' || entry === 'preserved-symlinked') {
          scriptDirectory = join(root, 'isolated-link');
          symlinkSync(isolated, scriptDirectory, 'dir');
        }
        let script = join(scriptDirectory, 'lint.js');
        if (entry === 'file-symlinked') {
          script = join(isolated, 'lint-link.js');
          symlinkSync(join(isolated, 'lint.js'), script);
        }
        const result = run(['yamllint'], '', script, {
          env:
            entry === 'preserved-symlinked'
              ? { NODE_OPTIONS: '--preserve-symlinks-main' }
              : {},
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('Incremental PR lint.');
        expect(result.calls).toEqual([
          {
            name: 'yamllint',
            args: ['--format', 'github', '--', './workflow.yml'],
          },
        ]);
      },
    );

    it('invokes the existing full shell lane for changed sourced helpers', () => {
      put('entry.sh', '#!/bin/sh\n. ./helper\n');
      put('helper', 'value=old\n');
      baseSha = commit();
      put('helper', 'value=new\n');
      commit();
      const result = run(['shellcheck']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        {
          name: 'shellcheck',
          args: [
            '-x',
            '--check-sourced',
            '--enable=all',
            '--exclude=SC2002,SC2129,SC2310',
            '--severity=warning',
            '--format=gcc',
            '--color=never',
            'entry.sh',
          ],
        },
      ]);
      expect(result.stdout).toContain('note: diagnostic');
    });

    it('spreads the shell lane across one shellcheck invocation per script', () => {
      put('a.sh', '#!/bin/sh\necho a\n');
      put('b.sh', '#!/bin/sh\necho b\n');
      put('c.sh', '#!/bin/sh\necho c\n');
      commit();
      const result = run(['shellcheck']);
      expect(result.status, result.stderr).toBe(0);
      // `-n 1` gives `xargs -P` work to parallelize: each script is its own
      // invocation, so the calls arrive in nondeterministic order.
      const targets = result.calls
        .filter(({ name }) => name === 'shellcheck')
        .map(({ args }) => args.at(-1))
        .sort();
      expect(targets).toEqual(['a.sh', 'b.sh', 'c.sh']);
      // Every child's diagnostic must survive the per-child capture and the
      // cat: a folded capture keeps this case green while losing N-1 of them.
      expect(result.stdout.match(/note: diagnostic/g) ?? []).toHaveLength(3);
    });

    it('fails the shell lane after reporting a finding', () => {
      put('entry.sh', '#!/bin/sh\necho hi\n');
      commit();
      const result = run(['shellcheck'], 'shellcheck');
      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain('note: diagnostic');
    });

    it('pins the parallel xargs flag in the shellcheck lane', () => {
      // `-P` is the flag that parallelizes: without it, `-n 1` alone makes
      // the lane slower than the old batched invocation. The `sh -c` wrapper
      // is how each child gets its own output file, so dropping it (or `-P`)
      // reds this case. `\d+` alone accepts `-P 1`, so pin the parsed count
      // to the exported clamp or a serial fallback keeps every case green.
      const shellcheckRun = getLinters().shellcheck.run;
      expect(shellcheckRun).toMatch(/xargs -P \d+ -n 1 sh -c 'shellcheck/);
      expect(Number(/xargs -P (\d+) -n 1/.exec(shellcheckRun)[1])).toBe(
        shellcheckJobs(),
      );
    });

    it('clamps the shellcheck fan-out to eight jobs', () => {
      // The lane's own comment promises the 8-job bound prevents a high-core
      // runner from flooding the host; `\d+` matches `-P 1` and `-P 96`
      // equally, so the clamp must be asserted off the computed value.
      expect(shellcheckJobs(64)).toBe(8);
      expect(shellcheckJobs(1)).toBe(1);
    });

    it('skips every lane and installer for deletion-only or unsupported-file changes', () => {
      git('rm', 'unchanged.ts');
      put('image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      commit();
      const result = run([
        'setup',
        'eslint',
        'prettier',
        'shellcheck',
        'yamllint',
        'actionlint',
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([]);
      expect(result.stdout).toContain('Skipping eslint');
      expect(result.stdout).toContain('Skipping prettier');
      expect(result.stdout).toContain('Skipping shellcheck');
    });

    it('announces a history fallback on a workflow run but not a config one', () => {
      put('changed.ts');
      commit();
      const summary = join(root, 'step-summary.md');
      const never = 'deadbeef'.repeat(5);
      const history = run(['eslint'], '', lintScript, {
        env: {
          LINT_BASE_SHA: never,
          GITHUB_ACTIONS: 'true',
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      expect(history.status, history.stderr).toBe(0);
      expect(history.stdout).toContain(
        '::warning::Incremental selection unavailable',
      );
      expect(readFileSync(summary, 'utf8')).toContain(
        'Incremental lint unavailable: Incremental selection unavailable',
      );

      // A configuration/dependency fallback is routine: no annotation, no
      // summary line, or the signal becomes noise nobody reads.
      rmSync(summary, { force: true });
      put('eslint.config.js', 'export default [];\n');
      commit();
      const config = run(['eslint'], '', lintScript, {
        env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary },
      });
      expect(config.status, config.stderr).toBe(0);
      expect(config.stdout).not.toContain('::warning::');
      expect(existsSync(summary)).toBe(false);
    });

    it('installs only the linters a changed file needs', () => {
      put('changed.yml', 'name: test\n');
      commit();
      const env = hermeticEnv();
      expect(() =>
        execFileSync('sh', ['-c', 'command -v yamllint'], {
          env,
          stdio: 'ignore',
        }),
      ).toThrow();
      // The child does not use this PATH verbatim: it applies getLinterPath(),
      // which appends $HOME/.local/bin on Linux — where this repository's own
      // `pip3 install --user yamllint` lands. The fixture home has no such
      // directory, so the net above and the PATH under test still agree.
      expect(existsSync(join(env.HOME, '.local', 'bin'))).toBe(false);
      const result = run(['setup'], '', lintScript, {
        // Hermetic PATH: an ambient yamllint from a developer venv or a runner
        // image would satisfy `command -v` and hide the installer.
        env,
        omit: ['yamllint'],
        extra: ['pip3'],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        { name: 'pip3', args: ['install', '--user', 'yamllint==1.35.1'] },
      ]);
    });

    it('runs no installer when the diff selects no lane', () => {
      git('rm', 'unchanged.ts');
      put('image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      commit();
      const result = run(['setup'], '', lintScript, {
        env: hermeticEnv(),
        omit: ['eslint', 'prettier', 'shellcheck', 'actionlint', 'yamllint'],
        extra: ['pip3'],
      });
      expect(result.status, result.stderr).toBe(0);
      // setupLinters must skip a lane with nothing to lint *before* checking for
      // its binary; otherwise every PR pays the tarball and pip installs this
      // optimization removed, and no assertion could see it.
      expect(result.calls).toEqual([]);
    });

    it('keeps the spawned linter temp dir inside the fixture', () => {
      put('changed.ts');
      commit();
      const result = run(['setup']);
      expect(result.status, result.stderr).toBe(0);
      // The child resolves RUNNER_TEMP/qwen-code-linters/<run>-<attempt>-<job>
      // from the pinned env, so its rmSync/mkdirSync stays in the fixture.
      expect(
        existsSync(join(repo, 'qwen-code-linters', '1-1-lint-scope-test')),
      ).toBe(true);
    });

    it('reports every failing Prettier config group in one run', () => {
      // Two groups, because `nested/` carries its own config. A first-failure
      // exit would report the root group and never check the nested one.
      put('package.json', '{"type":"module"}\n');
      put('nested/.prettierrc.json', '{"semi":false}\n');
      baseSha = commit();
      put('root-file.js', 'const  root=1;\n');
      put('nested/nested-file.js', 'const  nested=1;\n');
      commit();
      const result = spawnSync(process.execPath, [lintScript, '--prettier'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          LINT_BASE_SHA: baseSha,
          PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain('Checking .');
      expect(result.stdout).toContain('Checking nested');
      expect(result.stdout + result.stderr).toContain('root-file.js');
      expect(result.stdout + result.stderr).toContain('nested-file.js');
    });

    it('resolves a real Prettier target that sits below its config group', () => {
      // The group directory is the nearest config-bearing ancestor, not
      // dirname(file), so a target named by basename alone does not exist from
      // that cwd and Prettier would check nothing.
      put('package.json', '{"type":"module"}\n');
      baseSha = commit();
      put('below/deeper/bad.js', 'const  x=1;\n');
      commit();
      const result = spawnSync(process.execPath, [lintScript, '--prettier'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          LINT_BASE_SHA: baseSha,
          PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout + result.stderr).toContain('below/deeper/bad.js');
    });

    it.each(['eslint', 'prettier'])(
      'reports real %s errors in a literal filename with glob characters',
      (lane) => {
        put('package.json', '{"type":"module"}\n');
        put(
          'eslint.config.js',
          "export default [{rules: {'no-debugger': 'error'}}];\n",
        );
        baseSha = commit();
        put('-bad [x].js', 'debugger\n');
        commit();
        const result = spawnSync(process.execPath, [lintScript, `--${lane}`], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            LINT_BASE_SHA: baseSha,
            PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
          },
        });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stdout + result.stderr).toContain('-bad [x].js');
        expect(result.stdout + result.stderr).toContain(
          lane === 'eslint' ? 'no-debugger' : 'Code style issues',
        );
        expect(readFileSync(join(repo, '-bad [x].js'), 'utf8')).toBe(
          'debugger\n',
        );
      },
    );

    it('honors nested config and ignore files in the actual experimental Prettier CLI', () => {
      put('.prettierignore', 'nested/root-ignored.js\n');
      put('nested/.gitignore', 'generated.js\n');
      put('nested/.prettierrc.json', '{"semi":false}\n');
      baseSha = commit();
      put('nested/manual.js', 'const x = 1\n');
      put('nested/root-ignored.js', 'const x=1\n');
      put('nested/generated.js', 'const x=1\n');
      git('add', '-f', 'nested/generated.js');
      commit();
      const result = spawnSync(process.execPath, [lintScript, '--prettier'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          LINT_BASE_SHA: baseSha,
          PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(join(repo, 'nested/generated.js'), 'utf8')).toBe(
        'const x=1\n',
      );
    });

    it('preserves the full ESLint command when no opt-in is supplied', () => {
      baseSha = '';
      const result = run(['eslint']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([{ name: 'npm', args: ['run', 'lint:ci'] }]);
    });

    it('bounds parallel workers on the full Prettier command', () => {
      baseSha = '';
      const result = run(['prettier']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        {
          name: 'prettier',
          args: [
            '--experimental-cli',
            '--check',
            '.',
            '--cache-location',
            PRETTIER_CACHE_LOCATION,
            '--parallel-workers',
            String(prettierWorkers()),
          ],
        },
      ]);
    });
  },
);
