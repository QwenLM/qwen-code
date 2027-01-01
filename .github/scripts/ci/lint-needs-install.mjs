#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Demand-driven dependency installation gate and lightweight tool provisioner
// for `lint_and_static` in `.github/workflows/ci.yml`.
//
// Decides whether the job actually needs a full `corepack pnpm install` or can
// satisfy its active checks (`Run Prettier` + `Check lint gate freshness`, and
// on `github_ci_only` with zero ESLint targets, `Run lint gate freshness tests`)
// with only the lockfile-pinned zero-dependency `prettier` and `yaml` packages.
//
// Must remain strictly Node-builtin-only (plus `scripts/lint-scope.js`, which
// is itself Node-builtin-only) so it runs before any `node_modules` exist.
// Always fails closed to `need_node_modules=true` on any error or ambiguity.

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLintScope } from '../../../scripts/lint-scope.js';

const LIGHTWEIGHT_PROFILES = new Set(['docs_only', 'github_ci_only']);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const TOOLS_CACHE_SCHEMA = 'v1';

/**
 * Extracts the exact locked version of a root devDependency from
 * `pnpm-lock.yaml` (`importers['.'].devDependencies.<pkg>.version`), stripping
 * any pnpm peer-dependency suffix (`(...)`). Returns null if missing or
 * ambiguous so callers fail closed.
 */
export function parseLockedRootDevDepVersion(lockfileText, packageName) {
  if (typeof lockfileText !== 'string' || !lockfileText) return null;
  const lines = lockfileText.split(/\r?\n/);

  let inImporters = false;
  let inRootImporter = false;
  let inDevDeps = false;
  let inTargetPkg = false;
  let version = null;

  const escapedPkg = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pkgLineRe = new RegExp(`^ {6}(?:'${escapedPkg}'|${escapedPkg}):\\s*$`);

  for (const line of lines) {
    if (!inImporters) {
      if (line === 'importers:') inImporters = true;
      continue;
    }
    if (/^\S/.test(line)) break;

    if (!inRootImporter) {
      if (line === '  .:' || line === "  '.':") inRootImporter = true;
      continue;
    }
    if (/^ {2}\S/.test(line)) break;

    if (!inDevDeps) {
      if (line === '    devDependencies:') inDevDeps = true;
      continue;
    }
    if (/^ {4}\S/.test(line)) break;

    if (pkgLineRe.test(line)) {
      inTargetPkg = true;
      continue;
    }
    if (inTargetPkg) {
      if (/^ {6}\S/.test(line)) break;
      const match = /^ {8}version:\s*'?([^\s'()]+)'?/.exec(line);
      if (match) {
        version = match[1];
        break;
      }
    }
  }

  if (!version || !SEMVER_RE.test(version)) return null;
  return version;
}

/**
 * Pure demand-driven decision: returns `{ needNodeModules, reason,
 * prettierVersion, yamlVersion }`.
 *
 * `needNodeModules` is `false` ONLY when:
 *   1. `eventName === 'pull_request'` (never on push / merge_group / dispatch)
 *   2. `ciProfile` is `docs_only` or `github_ci_only`
 *   3. On `github_ci_only`, incremental lint scope is available and selects
 *      zero ESLint targets (`!scope.full && scope.eslint.length === 0`)
 *   4. Both `prettier` and `yaml` versions resolve cleanly from `pnpm-lock.yaml`
 */
export function decideLintInstall({
  eventName,
  ciProfile,
  scope = null,
  lockfileText,
}) {
  if (eventName !== 'pull_request') {
    return {
      needNodeModules: true,
      reason: `non-PR event (${eventName || 'unset'}) requires full install`,
      prettierVersion: '',
      yamlVersion: '',
    };
  }

  if (!LIGHTWEIGHT_PROFILES.has(ciProfile)) {
    return {
      needNodeModules: true,
      reason: `profile '${ciProfile || 'unset'}' requires full node_modules`,
      prettierVersion: '',
      yamlVersion: '',
    };
  }

  if (ciProfile === 'github_ci_only') {
    if (!scope || typeof scope !== 'object') {
      return {
        needNodeModules: true,
        reason: 'incremental lint scope unavailable for github_ci_only',
        prettierVersion: '',
        yamlVersion: '',
      };
    }
    if (scope.full) {
      return {
        needNodeModules: true,
        reason: `full lint scope active (${scope.reason || 'unknown'}); ESLint requires full node_modules`,
        prettierVersion: '',
        yamlVersion: '',
      };
    }
    if (!Array.isArray(scope.eslint) || scope.eslint.length > 0) {
      return {
        needNodeModules: true,
        reason: `ESLint has ${Array.isArray(scope.eslint) ? scope.eslint.length : 'unknown'} target(s) on github_ci_only`,
        prettierVersion: '',
        yamlVersion: '',
      };
    }
  }

  const prettierVersion = parseLockedRootDevDepVersion(
    lockfileText,
    'prettier',
  );
  const yamlVersion = parseLockedRootDevDepVersion(lockfileText, 'yaml');
  if (!prettierVersion || !yamlVersion) {
    return {
      needNodeModules: true,
      reason:
        'could not parse pinned prettier/yaml versions from pnpm-lock.yaml',
      prettierVersion: '',
      yamlVersion: '',
    };
  }

  return {
    needNodeModules: false,
    reason:
      ciProfile === 'docs_only'
        ? 'docs_only only needs locked prettier and yaml'
        : 'github_ci_only has zero ESLint targets and only needs locked prettier and yaml',
    prettierVersion,
    yamlVersion,
  };
}

function readPackageVersion(pkgJsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    return typeof parsed.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

function hasValidToolDir(toolDir, prettierVersion, yamlVersion) {
  return (
    readPackageVersion(join(toolDir, 'node_modules/prettier/package.json')) ===
      prettierVersion &&
    readPackageVersion(join(toolDir, 'node_modules/yaml/package.json')) ===
      yamlVersion &&
    existsSync(join(toolDir, 'node_modules/.bin/prettier'))
  );
}

/**
 * Provisions the locked zero-dependency `prettier` and `yaml` packages into a
 * dedicated tool directory (reused across runs only under trusted
 * `XDG_DATA_HOME`, otherwise per-run under `RUNNER_TEMP`) and links them into
 * `<cwd>/node_modules` so `scripts/lint.js` and `check-lint-gate-freshness.mjs`
 * resolve them natively without a full `pnpm install`.
 */
export function provisionLightweightLintTools({
  cwd = process.cwd(),
  env = process.env,
  prettierVersion,
  yamlVersion,
  runNpm = (args, opts) =>
    execFileSync('npm', args, { stdio: 'inherit', ...opts }),
  verifyImports = (targetCwd, expectedPrettier, expectedYaml) => {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          'const prettier = await import("prettier");',
          'const yaml = await import("yaml");',
          'if (typeof prettier.getFileInfo !== "function") throw new Error("prettier.getFileInfo missing");',
          'if (typeof yaml.parseDocument !== "function") throw new Error("yaml.parseDocument missing");',
          'console.log(prettier.version);',
        ].join(' '),
      ],
      { cwd: targetCwd, env, encoding: 'utf8' },
    ).trim();
    if (out !== expectedPrettier) {
      throw new Error(
        `Provisioned prettier version mismatch: expected ${expectedPrettier}, got ${out}`,
      );
    }
    const pkgVer = readPackageVersion(
      join(targetCwd, 'node_modules/yaml/package.json'),
    );
    if (pkgVer !== expectedYaml) {
      throw new Error(
        `Provisioned yaml version mismatch: expected ${expectedYaml}, got ${pkgVer}`,
      );
    }
  },
} = {}) {
  if (!SEMVER_RE.test(String(prettierVersion ?? ''))) {
    throw new Error(`Invalid prettier version: ${prettierVersion}`);
  }
  if (!SEMVER_RE.test(String(yamlVersion ?? ''))) {
    throw new Error(`Invalid yaml version: ${yamlVersion}`);
  }

  const cacheKey = `${TOOLS_CACHE_SCHEMA}-prettier-${prettierVersion}-yaml-${yamlVersion}`;
  // `Create isolated HOME` sets XDG_DATA_HOME only on trusted persistent
  // runners (never on untrusted forks or hosted runners).
  const toolDir = env.XDG_DATA_HOME
    ? join(env.XDG_DATA_HOME, 'qwen-lint-tools', cacheKey)
    : join(
        env.RUNNER_TEMP || tmpdir(),
        `qwen-lint-tools-${env.GITHUB_RUN_ID || process.pid}-${env.GITHUB_RUN_ATTEMPT || 1}`,
        cacheKey,
      );

  let cacheHit = hasValidToolDir(toolDir, prettierVersion, yamlVersion);
  if (cacheHit) {
    console.log(`Lightweight lint tools cache: hit (${toolDir})`);
  } else {
    console.log(`Lightweight lint tools cache: miss (${toolDir})`);
    mkdirSync(dirname(toolDir), { recursive: true });
    const stageDir = mkdtempSync(join(dirname(toolDir), '.stage-lint-tools-'));
    try {
      writeFileSync(
        join(stageDir, 'package.json'),
        JSON.stringify({ name: 'qwen-lightweight-lint-tools', private: true }),
      );
      runNpm(
        [
          'install',
          '--no-save',
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          '--prefer-offline',
          `prettier@${prettierVersion}`,
          `yaml@${yamlVersion}`,
        ],
        { cwd: stageDir, env },
      );
      if (!hasValidToolDir(stageDir, prettierVersion, yamlVersion)) {
        throw new Error(
          `Lightweight install did not produce prettier@${prettierVersion} and yaml@${yamlVersion}`,
        );
      }
      try {
        renameSync(stageDir, toolDir);
      } catch {
        if (!hasValidToolDir(toolDir, prettierVersion, yamlVersion)) {
          // Only corrupt/partial residue (never a valid live cache) is moved
          // aside so a concurrent slot's live symlinks are never deleted.
          const corruptAside = `${toolDir}.corrupt-${process.pid}-${Date.now()}`;
          try {
            renameSync(toolDir, corruptAside);
          } catch {
            // Another writer may have already moved or replaced it.
          } finally {
            rmSync(corruptAside, { recursive: true, force: true });
          }
          try {
            renameSync(stageDir, toolDir);
          } catch (retryErr) {
            if (!hasValidToolDir(toolDir, prettierVersion, yamlVersion)) {
              throw retryErr;
            }
          }
        }
      }
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  const nodeModulesDir = join(cwd, 'node_modules');
  const binDir = join(nodeModulesDir, '.bin');
  rmSync(nodeModulesDir, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true });
  try {
    symlinkSync(
      join(toolDir, 'node_modules/prettier'),
      join(nodeModulesDir, 'prettier'),
      'dir',
    );
    symlinkSync(
      join(toolDir, 'node_modules/yaml'),
      join(nodeModulesDir, 'yaml'),
      'dir',
    );
    symlinkSync(
      join(toolDir, 'node_modules/.bin/prettier'),
      join(binDir, 'prettier'),
    );
    verifyImports(cwd, prettierVersion, yamlVersion);
  } catch (err) {
    rmSync(nodeModulesDir, { recursive: true, force: true });
    throw err;
  }

  return { toolDir, cacheHit };
}

function writeOutputs(env, decision) {
  const lines = [
    `need_node_modules=${decision.needNodeModules ? 'true' : 'false'}`,
    `prettier_version=${decision.prettierVersion}`,
    `yaml_version=${decision.yamlVersion}`,
  ];
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`, 'utf8');
  }
  console.log(
    `Lint install mode: need_node_modules=${decision.needNodeModules} (${decision.reason})`,
  );
}

async function runCli(argv) {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'provision') {
    const [prettierVersion, yamlVersion] = rest;
    provisionLightweightLintTools({ prettierVersion, yamlVersion });
    return;
  }

  const cwd = process.cwd();
  const eventName =
    process.env.EVENT_NAME ?? process.env.GITHUB_EVENT_NAME ?? '';
  const ciProfile = process.env.CI_PROFILE ?? '';

  try {
    const lockfileText = readFileSync(join(cwd, 'pnpm-lock.yaml'), 'utf8');
    let scope = null;
    if (eventName === 'pull_request' && ciProfile === 'github_ci_only') {
      scope = await getLintScope({ cwd, baseSha: process.env.LINT_BASE_SHA });
    }
    const decision = decideLintInstall({
      eventName,
      ciProfile,
      scope,
      lockfileText,
    });
    writeOutputs(process.env, decision);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(
      `::warning::lint-needs-install failed closed (${message}); using full pnpm install.`,
    );
    writeOutputs(process.env, {
      needNodeModules: true,
      reason: `fail-closed error: ${message}`,
      prettierVersion: '',
      yamlVersion: '',
    });
  }
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
