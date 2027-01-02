#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getLintScope } from './lint-scope.js';

const ACTIONLINT_VERSION = '1.7.12';
const SHELLCHECK_VERSION = '0.11.0';
const YAMLLINT_VERSION = '1.35.1';
// shellcheck spends ~0.45s of serial startup+parse per script; 95 of them
// made the lane the Lint & Static tail (#19159). Bound the fan-out so a
// high-core runner cannot flood the host with processes.
export const shellcheckJobs = (cpus = availableParallelism()) =>
  Math.min(cpus, 8);
const SHELLCHECK_JOBS = shellcheckJobs();
// prettier --experimental-cli creates its WorkTank pool with autoInstantiate
// and defaults to os.cpus().length - 1, which reads host vCPUs instead of
// cgroup quotas inside containers (such as ecs-qwen-ephemeral 4 vCPU / 8 GiB
// slots on a many-vCPU host) and OOM-kills the container (#21028). Bound
// workers with cgroup-aware availableParallelism(), capped at 8 (~3.3 GiB
// peak RSS) and floored at 1 because Prettier treats 0 as unset.
export const prettierWorkers = (cpus = availableParallelism()) =>
  Math.max(1, Math.min(cpus, 8));
const PRETTIER_WORKERS = prettierWorkers();
const ACTIONLINT_SHA256 = {
  linux_amd64:
    '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8',
  linux_arm64:
    '325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6',
  darwin_amd64:
    '5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644',
  darwin_arm64:
    'aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f',
};
const SHELLCHECK_SHA256 = {
  'linux.x86_64':
    '8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198',
  'linux.aarch64':
    '12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588',
  'darwin.x86_64':
    '3c89db4edcab7cf1c27bff178882e0f6f27f7afdf54e859fa041fca10febe4c6',
  'darwin.aarch64':
    '56affdd8de5527894dca6dc3d7e0a99a873b0f004d7aabc30ae407d3f48b0a79',
};

function sanitizePathPart(value) {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}

export function getLinterTempDir({
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const baseDir = env.RUNNER_TEMP || tmpdir();
  const runId = env.GITHUB_RUN_ID;

  if (runId) {
    return join(
      baseDir,
      'qwen-code-linters',
      [
        sanitizePathPart(runId),
        sanitizePathPart(env.GITHUB_RUN_ATTEMPT || '1'),
        sanitizePathPart(env.GITHUB_JOB || 'job'),
      ].join('-'),
    );
  }

  const workspaceHash = createHash('sha256')
    .update(cwd)
    .digest('hex')
    .slice(0, 16);
  return join(baseDir, 'qwen-code-linters', `local-${workspaceHash}`);
}

export function getLinterCacheDir({
  env = process.env,
  homeDir = homedir(),
} = {}) {
  return join(
    env.XDG_CACHE_HOME || join(homeDir, '.cache'),
    'qwen-code',
    'linters',
  );
}

export function getCachedArchiveInstaller({
  cacheArchive,
  localArchive,
  expectedSha256,
  downloadUrl,
  archiveCheck,
  extract,
  executable,
}) {
  if (!expectedSha256) {
    throw new Error(`Missing SHA-256 pin for ${downloadUrl}`);
  }
  return `
      set -e
      verify_sha256() {
        "${process.execPath}" -e 'const {createHash}=require("node:crypto");const {readFileSync}=require("node:fs");const actual=createHash("sha256").update(readFileSync(process.argv[1])).digest("hex");if(actual!==process.argv[2]){console.error("SHA-256 mismatch for "+process.argv[1]+": expected "+process.argv[2]+", got "+actual);process.exit(1)}' "$1" "$2"
      }
      mkdir -p "${dirname(cacheArchive)}" || true
      if ! cp "${cacheArchive}" "${localArchive}" 2>/dev/null \
        || ! verify_sha256 "${localArchive}" "${expectedSha256}"; then
        rm -f "${localArchive}"
        download_attempt=1
        download_max_attempts=3
        # curl --retry discards partial output before retrying, so keep our own
        # loop and resume at the bytes already received. The rm -f above leaves
        # no file, so attempt 1 starts at offset 0; the 33/36 branch drops the
        # partial so a mirror answering a ranged request with 200 resets to
        # offset 0 instead of re-sending the same offset until the budget is
        # spent. The budget is per archive (3 x --max-time 90 + 15s backoff), so
        # a step provisioning both archives inside one 5-minute step can still
        # cut the second one off, as curl --retry 2 could before this loop.
        while :; do
          set -- -fsSL --connect-timeout 10 --max-time 90 --continue-at -
          if curl "$@" -o "${localArchive}" "${downloadUrl}"; then
            break
          else
            curl_status=$?
          fi
          if [ "$curl_status" -eq 33 ] || [ "$curl_status" -eq 36 ]; then
            rm -f "${localArchive}"
          fi
          if [ "$download_attempt" -ge "$download_max_attempts" ]; then
            echo "Linter download failed after ${'${download_max_attempts}'} attempts (curl exit $curl_status): ${downloadUrl}" >&2
            exit "$curl_status"
          fi
          delay=$((download_attempt * 5))
          echo "Linter download failed (curl exit $curl_status); retrying in ${'${delay}'}s..." >&2
          sleep "$delay"
          download_attempt=$((download_attempt + 1))
        done
        verify_sha256 "${localArchive}" "${expectedSha256}"
        ${archiveCheck}
        cache_tmp=''
        if cache_tmp="$(mktemp "${cacheArchive}.XXXXXX")" \
          && cp "${localArchive}" "$cache_tmp" \
          && "${process.execPath}" -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' "$cache_tmp" "${cacheArchive}"; then
          :
        else
          [ -z "$cache_tmp" ] || rm -f "$cache_tmp"
          echo "Warning: could not persist linter archive to ${cacheArchive}" >&2
        fi
        cache_result=miss
      else
        cache_result=hit
      fi
      ${extract}
      test -x "${executable}"
      if [ "$GITHUB_JOB" = lint_and_static ]; then
        echo "::notice title=CI linter archive::$cache_result"
      fi
  `;
}

const TEMP_DIR = getLinterTempDir();
// Share versioned archives; extracted binaries stay job-scoped in TEMP_DIR.
const CACHE_DIR = getLinterCacheDir();

function getPlatformArch() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'linux' && arch === 'x64') {
    return {
      actionlint: 'linux_amd64',
      shellcheck: 'linux.x86_64',
    };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return {
      actionlint: 'linux_arm64',
      shellcheck: 'linux.aarch64',
    };
  }
  if (platform === 'darwin' && arch === 'x64') {
    return {
      actionlint: 'darwin_amd64',
      shellcheck: 'darwin.x86_64',
    };
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return {
      actionlint: 'darwin_arm64',
      shellcheck: 'darwin.aarch64',
    };
  }
  throw new Error(`Unsupported platform/architecture: ${platform}/${arch}`);
}

/**
 * @typedef {{
 *   check: string;
 *   installer: string;
 *   run: string;
 *   usesArchiveCache?: boolean;
 * }}
 */

// Both git-sourced lanes stage the git file list and refuse to hand an empty
// one to the linter; build the two guard fragments once per stage (the same
// parameterized-shell pattern as getCachedArchiveInstaller) so the five
// copies cannot drift apart again.
const stageGitFileList = (label) => `
      files="$(git ls-files)" || { echo "${label}: git ls-files failed; refusing to lint an empty file list" >&2; exit 1; }`;

const refuseEmptyList = (label, variable, reason) => `
      if [ -z "$${variable}" ]; then
        echo "${label}: ${reason}; refusing to pass on an empty file list" >&2
        exit 1
      fi`;

let lintersCache;

// Built lazily: getPlatformArch() throws on platforms where the POSIX-only
// linters cannot run (e.g. Windows test hosts importing getLinterTempDir).
/** @returns {{[linterName: string]: Linter}} */
export function getLinters() {
  if (!lintersCache) {
    const platformArch = getPlatformArch();
    const actionlintArchive = join(
      CACHE_DIR,
      `actionlint_${ACTIONLINT_VERSION}_${platformArch.actionlint}.tar.gz`,
    );
    const shellcheckArchive = join(
      CACHE_DIR,
      `shellcheck_${SHELLCHECK_VERSION}_${platformArch.shellcheck}.tar.xz`,
    );
    const actionlintLocalArchive = join(TEMP_DIR, '.actionlint.tgz');
    const shellcheckLocalArchive = join(TEMP_DIR, '.shellcheck.txz');
    lintersCache = {
      actionlint: {
        usesArchiveCache: true,
        check: 'command -v actionlint',
        installer: `
      mkdir -p "${TEMP_DIR}/actionlint"
      ${getCachedArchiveInstaller({
        cacheArchive: actionlintArchive,
        localArchive: actionlintLocalArchive,
        expectedSha256: ACTIONLINT_SHA256[platformArch.actionlint],
        downloadUrl: `https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_${platformArch.actionlint}.tar.gz`,
        archiveCheck: `tar -tzf "${actionlintLocalArchive}" >/dev/null`,
        extract: `tar -xzf "${actionlintLocalArchive}" -C "${TEMP_DIR}/actionlint"`,
        executable: join(TEMP_DIR, 'actionlint', 'actionlint'),
      })}
    `,
        run: `
      actionlint \
        -color \
        -pyflakes= \
        -shellcheck= \
        -ignore 'SC2002:' \
        -ignore 'SC2016:' \
        -ignore 'SC2129:' \
        -ignore 'unexpected key "deployment" for "environment" section' \
        -ignore 'unexpected key "queue" for "concurrency" section' \
        -ignore 'label ".+" is unknown'
    `,
      },
      shellcheck: {
        usesArchiveCache: true,
        check: 'command -v shellcheck',
        installer: `
      mkdir -p "${TEMP_DIR}/shellcheck"
      ${getCachedArchiveInstaller({
        cacheArchive: shellcheckArchive,
        localArchive: shellcheckLocalArchive,
        expectedSha256: SHELLCHECK_SHA256[platformArch.shellcheck],
        downloadUrl: `https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.${platformArch.shellcheck}.tar.xz`,
        archiveCheck: `tar -tf "${shellcheckLocalArchive}" >/dev/null`,
        extract: `tar -xf "${shellcheckLocalArchive}" -C "${TEMP_DIR}/shellcheck" --strip-components=1`,
        executable: join(TEMP_DIR, 'shellcheck', 'shellcheck'),
      })}
    `,
        // Refuse an empty list: xargs -n 1 otherwise exits 0 after linting
        // nothing (the dubious-ownership failure, #12647).
        run: `${stageGitFileList('shellcheck')}
      # The stock Gradle wrapper is regenerated by Gradle's wrapper task.
      candidates="$(printf '%s\\n' "$files" | grep -v '^integration-tests/terminal-bench/' | grep -v '^packages/mobile-shell/gradlew$' | grep -E '^([^.]+|.*\\.(sh|zsh|bash))$')"${refuseEmptyList(
        'shellcheck',
        'candidates',
        'git ls-files matched no shell-script candidates',
      )}
      scripts="$(printf '%s\\n' "$candidates" | xargs file --mime-type | grep 'text/x-shellscript' | awk '{ print substr($1, 1, length($1)-1) }')"${refuseEmptyList(
        'shellcheck',
        'scripts',
        'file --mime-type detected no shell scripts',
      )}
      # -n 1 is what makes -P effective: without it xargs batches every
      # script into one serial invocation and the jobs flag never engages.
      # -x keeps --check-sourced following source into helpers once each
      # invocation sees a single file; a per-child output file keeps parallel
      # children from tearing a diagnostic mid-line into the shared pipe.
      shellcheck_out="${TEMP_DIR}/shellcheck-out-$$"
      mkdir -p "$shellcheck_out" || {
        echo "shellcheck: cannot create $shellcheck_out; refusing to pass having linted nothing" >&2
        exit 1
      }
      printf '%s\\n' "$scripts" | xargs -P ${SHELLCHECK_JOBS} -n 1 sh -c 'shellcheck -x --check-sourced --enable=all --exclude=SC2002,SC2129,SC2310 --severity=warning --format=gcc --color=never "$2" > "$1/$$"' sh "$shellcheck_out"
      status=$?
      # A child whose redirect fails exits before shellcheck runs and
      # leaves no capture file; the terminal rm -rf then masks xargs' 123.
      # The count guard is independent of the findings gate below: a
      # shellcheck that reports a finding exits non-zero yet still writes
      # its capture file, so only a missing capture may trip this check.
      # Emit whatever diagnostics were captured before the guard can fail,
      # so a transient capture failure stays distinguishable from a
      # genuinely broken script. No sed severity rewrite: --severity=warning
      # already suppresses note/style lines.
      cat "$shellcheck_out"/*
      # BSD/macOS wc right-aligns its count with leading spaces; strip them
      # or the message reads "captured        1 of        2 scripts".
      expected="$(printf '%s\\n' "$scripts" | wc -l | tr -d ' ')"
      actual="$(ls -1 "$shellcheck_out" | wc -l | tr -d ' ')"
      [ "$actual" -eq "$expected" ] || {
        echo "shellcheck: captured $actual of $expected scripts; refusing to pass" >&2
        rm -rf "$shellcheck_out"
        exit 1
      }
      rm -rf "$shellcheck_out"
      exit "$status"
    `,
      },
      yamllint: {
        check: 'command -v yamllint',
        installer: `pip3 install --user "yamllint==${YAMLLINT_VERSION}"`,
        // Stage the list and refuse to run on an empty one: when git
        // ls-files dies (the 2026-09-24 dubious-ownership failure, #12647)
        // the lane must fail on git's error, not on yamllint's usage screen
        // from a zero-file invocation — and `xargs -r` would turn that
        // failure into a false green.
        run: `${stageGitFileList('yamllint')}
      files="$(printf '%s\\n' "$files" | grep -E '\\.(yaml|yml)')"${refuseEmptyList(
        'yamllint',
        'files',
        'git ls-files matched no yaml files',
      )}
      printf '%s\\n' "$files" | xargs yamllint --format github
    `,
      },
    };
  }
  return lintersCache;
}

// tempDir defaults to the module TEMP_DIR on purpose: getLinters() builds
// every installer and extract path from that same constant, so a tempDir
// that differs from it would put a directory nothing was installed into on
// PATH.
export function getLinterPath({
  env = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  tempDir = TEMP_DIR,
} = {}) {
  const nodeBin = join(cwd, 'node_modules', '.bin');
  let path = `${nodeBin}:${tempDir}/actionlint:${tempDir}/shellcheck:${env.PATH}`;
  if (platform === 'darwin') {
    path = `${path}:${env.HOME}/Library/Python/3.12/bin`;
  } else if (platform === 'linux') {
    path = `${path}:${env.HOME}/.local/bin`;
  }
  return path;
}

function runCommand(command, stdio = 'inherit') {
  try {
    const env = { ...process.env };
    env.PATH = getLinterPath();
    execSync(command, { stdio, env });
    return true;
  } catch (_e) {
    return false;
  }
}

export function setupLinters(scope = { full: true }) {
  console.log('Setting up linters...');
  rmSync(TEMP_DIR, { recursive: true, force: true });
  mkdirSync(TEMP_DIR, { recursive: true });

  const linters = getLinters();
  for (const linter in linters) {
    if (!scope.full && !scope[linter]?.length && scope[linter] !== true)
      continue;
    const { check, installer, usesArchiveCache } = linters[linter];
    if (!runCommand(check, 'ignore')) {
      console.log(`Installing ${linter}...`);
      if (!runCommand(installer)) {
        console.error(
          `Failed to install ${linter}. Please install it manually.`,
        );
        process.exit(1);
      }
    } else if (
      usesArchiveCache &&
      process.env.GITHUB_JOB === 'lint_and_static'
    ) {
      console.log('::notice title=CI linter archive::preinstalled');
    }
  }
  console.log('All required linters are available.');
}

export function runESLint() {
  console.log('\nRunning ESLint...');
  if (!runCommand('npm run lint:ci')) {
    process.exit(1);
  }
}

export function runActionlint() {
  console.log('\nRunning actionlint...');
  if (!runCommand(getLinters().actionlint.run)) {
    process.exit(1);
  }
}

export function runShellcheck() {
  console.log('\nRunning shellcheck...');
  if (!runCommand(getLinters().shellcheck.run)) {
    process.exit(1);
  }
}

export function runYamllint() {
  console.log('\nRunning yamllint...');
  if (!runCommand(getLinters().yamllint.run)) {
    process.exit(1);
  }
}

// `--check`, not `--write`. `--write` reformats in place and exits 0
// whether or not anything changed, and no caller inspects the tree
// afterwards, so for the life of this script the Prettier lane reported a
// pass on unformatted code and CI discarded the rewrites when the job
// ended. ESLint does not cover the gap either: eslint.config.js loads
// eslint-config-prettier, which turns formatting rules off rather than
// enforcing them. `npm run format` remains the way to fix what this
// reports.
export const PRETTIER_CACHE_LOCATION =
  'node_modules/.cache/prettier-cli-cache.json';

export function runPrettier() {
  console.log('\nRunning Prettier...');
  if (
    !runCommand(
      `prettier --experimental-cli --check . --cache-location ${PRETTIER_CACHE_LOCATION} --parallel-workers ${PRETTIER_WORKERS}`,
    )
  ) {
    process.exit(1);
  }
}

// Prettier's experimental CLI only discovers a config or ignore file in the
// directory it starts from, so the lane has to chdir. One spawn per touched
// directory pays a cold start each (0.24 s measured, against a 37 s whole-repo
// run), which inverts on a wide diff: this repository holds 655 directories
// with prettier-eligible files. Group by the nearest ancestor that actually
// carries one instead, so a diff without nested configuration costs a single
// spawn.
const PRETTIER_CONFIG_FILE =
  /^(?:\.prettierrc(?:\.[^/]+)?|prettier\.config\.(?:js|cjs|mjs|ts)|\.prettierignore|\.gitignore)$/;

function prettierGroupFor(cwd, file, cache) {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    if (!cache.has(directory)) {
      let carriesConfig = false;
      try {
        carriesConfig = readdirSync(join(cwd, directory)).some((name) =>
          PRETTIER_CONFIG_FILE.test(name),
        );
      } catch {
        // An unreadable directory carries nothing this lane could load.
      }
      cache.set(directory, carriesConfig);
    }
    if (cache.get(directory)) return directory;
    if (directory === '.' || directory === '') return '.';
  }
}

function runChangedFiles(command, options, files) {
  if (files.length === 0) {
    console.log(`Skipping ${command}: no relevant changed files.`);
    return;
  }
  console.log(`\nRunning ${command} on ${files.length} selected files...`);
  // Explicit targets do not make the experimental Prettier CLI discover
  // nested config/ignore files. Start in the nearest directory that carries
  // one (see prettierGroupFor) and name each target relative to that
  // directory, so the file Prettier resolves is the file that was selected —
  // a bare basename would miss every file that sits below its group directory.
  const root = process.cwd();
  const configCache = new Map();
  const groups =
    command === 'prettier'
      ? Object.groupBy(files, (file) =>
          prettierGroupFor(root, file, configCache),
        )
      : { '.': files };
  // Accumulate failures instead of exiting on the first non-zero status:
  // Prettier runs per directory with directory-relative targets, so its own
  // output never names the directory, and aborting would leave the remaining
  // directories unchecked and unreported in the same run.
  let failed = false;
  for (const [directory, selected] of Object.entries(groups)) {
    const targets =
      command === 'prettier'
        ? selected.map((file) => posix.relative(directory, file))
        : selected;
    if (command === 'prettier') console.log(`\nChecking ${directory}`);
    // 50 keeps argv far below the OS limit while leaving room for long paths.
    for (let index = 0; index < targets.length; index += 50) {
      const result = spawnSync(
        command,
        [
          ...options,
          // Prettier's experimental CLI escapes paths after `--` as globs.
          // The ./ prefix already prevents filenames being parsed as options.
          ...(command === 'prettier' ? [] : ['--']),
          ...targets.slice(index, index + 50).map((file) => `./${file}`),
        ],
        {
          cwd: join(root, directory),
          env: { ...process.env, PATH: getLinterPath() },
          stdio: 'inherit',
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      if (result.error) console.error(result.error.message);
      if (result.status !== 0) failed = true;
    }
  }
  if (failed) process.exit(1);
}

// A history fallback is the one full scan nobody expects: the lane stays
// green while every file is checked, so without a signal the optimization can
// silently stop working — after #15381 a failing history fetch made 3 of 8
// sampled PR runs fall back to full lint with nothing in the UI showing it.
// Falling back because a lint config or dependency changed is routine and
// stays quiet. The summary is deduplicated because every lane invokes this
// script separately.
function announceHistoryFallback(scope) {
  const reason = scope.full ? (scope.reason ?? '') : '';
  if (!reason.startsWith('Incremental selection unavailable:')) return;
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  console.log(`::warning::${reason}; running the full lint`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const line = `- Incremental lint unavailable: ${reason}\n`;
  try {
    if (readFileSync(summary, 'utf8').includes(reason)) return;
  } catch {
    // Missing summary file is the normal first-write case.
  }
  appendFileSync(summary, line);
}

// The OpenAPI layout guard and its contract path are loaded on demand: the
// GitHub-only lanes run from a checkout without node_modules, pinned by
// scripts/tests/lint-scope.test.js, which copies lint.js next to lint-scope.js
// alone. A static import of either helper starts that copy with
// ERR_MODULE_NOT_FOUND before any lane runs (PR #23775 CI finding).
async function runContractLayoutGuard(scope) {
  const { CONTRACT_DOCUMENT } = await import('./contract-version-utils.js');
  const targetsContract =
    scope.full ||
    scope.prettier.some(
      (file) => file.replaceAll('\\', '/') === CONTRACT_DOCUMENT,
    );
  if (!targetsContract) return;
  const contractPath = join(process.cwd(), CONTRACT_DOCUMENT);
  if (!existsSync(contractPath)) return;
  const { checkContractLayout, formatContractLayoutError } = await import(
    './check-contract-layout.js'
  );
  console.log('\nChecking OpenAPI 80-column layout...');
  const result = await checkContractLayout(contractPath);
  if (!result.ok) {
    console.error(formatContractLayoutError(result));
    process.exit(1);
  }
}

async function main() {
  const args = process.argv.slice(2);

  const scope = await getLintScope();
  if (
    !scope.full &&
    scope.prettier.length &&
    (args.length === 0 || args.includes('--prettier'))
  ) {
    const { getFileInfo } = await import('prettier');
    const supported = await Promise.all(
      scope.prettier.map(async (file) =>
        (await getFileInfo(file)).inferredParser ? file : null,
      ),
    );
    scope.prettier = supported.filter(Boolean);
  }
  console.log(
    scope.full ? `Full lint: ${scope.reason}` : 'Incremental PR lint.',
  );
  announceHistoryFallback(scope);
  if (args.length === 0 || args.includes('--setup')) setupLinters(scope);
  const lanes = {
    eslint: () => {
      if (scope.full) {
        runESLint();
        return;
      }
      if (existsSync(join(process.cwd(), '.oxlintrc.json'))) {
        runChangedFiles(
          'oxlint',
          ['--deny-warnings', '--no-error-on-unmatched-pattern'],
          scope.eslint,
        );
      }
      runChangedFiles(
        'eslint',
        // `lint:ci` in package.json stays the source of truth for the
        // policy: flat-config `--ext` is additive to the config's own
        // `files` scope, and `lint-scope.js` selects the same file types.
        // Keep the three in step — a flag added only there is not applied
        // to this path, and `--no-warn-ignored` is required because
        // eslint.config.js globally ignores tracked vendored trees.
        [
          '--ext',
          '.ts,.tsx',
          '--max-warnings',
          '0',
          '--no-warn-ignored',
          '--concurrency',
          'auto',
        ],
        scope.eslint,
      );
    },
    actionlint: () => {
      if (scope.full || scope.actionlint) runActionlint();
      else console.log('Skipping actionlint: no workflow or action changes.');
    },
    shellcheck: () => {
      if (scope.full || scope.shellcheck) runShellcheck();
      else console.log('Skipping shellcheck: no shell or helper changes.');
    },
    yamllint: () =>
      scope.full
        ? runYamllint()
        : runChangedFiles('yamllint', ['--format', 'github'], scope.yamllint),
    prettier: async () => {
      if (scope.full) {
        runPrettier();
      } else {
        runChangedFiles(
          'prettier',
          [
            '--experimental-cli',
            '--check',
            '--ignore-unknown',
            '--parallel-workers',
            String(PRETTIER_WORKERS),
          ],
          scope.prettier,
        );
      }
      await runContractLayoutGuard(scope);
    },
  };
  for (const [name, run] of Object.entries(lanes)) {
    if (args.length === 0 || args.includes(`--${name}`)) await run();
  }
  if (args.length === 0) console.log('\nAll linting checks passed!');
}

// Run the CLI only when this file IS the entry point. The CI provisioning
// steps import the installer helpers (`getLinters`, `getLinterTempDir`); an
// unconditional main() made every such import execute a full lint pass
// instead of installing anything, silently, under continue-on-error
// (PR #16001 review, round 4). The argv[1] guard keeps `node -e` imports
// (no argv[1]) inert too.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
