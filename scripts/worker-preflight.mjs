#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync, statfsSync } from 'node:fs';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getHeapStatistics } from 'node:v8';

import { getPinnedPnpmPackage } from './pnpm-package.js';
import { findMissingPrerequisiteFiles } from './vitest-global-setup.js';

const PROBE_TIMEOUT_MS = 15_000;
const PROBE_MAX_BUFFER = 64 * 1024;

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'ComSpec',
  'TMPDIR',
  'TMP',
  'TEMP',
  'JAVA_HOME',
  'COREPACK_HOME',
  'XDG_CACHE_HOME',
  'LOCALAPPDATA',
  'PLAYWRIGHT_BROWSERS_PATH',
];

const REQUIRED_ARTIFACTS = [
  'packages/core/dist/index.js',
  'packages/sdk-typescript/dist/daemon/index.d.ts',
  'packages/web-shell/dist/types/index.d.ts',
];

const TREE_PUBLIC_TYPES_PATH =
  'node_modules/@pierre/trees/dist/model/publicTypes.d.ts';

const WINDOWS_EXTENSIONS = ['.exe', '.cmd', '.bat'];

const BROWSER_PROBE_SCRIPT = [
  'let chromium;',
  'try {',
  "  ({ chromium } = await import('playwright'));",
  '} catch (err) {',
  "  if (err?.code === 'ERR_MODULE_NOT_FOUND') {",
  "    console.log('missing');",
  '    process.exit(0);',
  '  }',
  '  process.exit(1);',
  '}',
  'let browser;',
  'try {',
  '  browser = await chromium.launch({ headless: true, timeout: 6000 });',
  '  const page = await browser.newPage({ offline: true });',
  '  page.setDefaultTimeout(2500);',
  "  await page.setContent('<div>Ready</div>');",
  '  const shot = await page.screenshot();',
  "  const text = await page.locator('div').innerText();",
  "  console.log(shot.length > 0 && text === 'Ready' ? 'rendered' : 'unavailable');",
  '} catch (err) {',
  '  const [message] = String(err?.message ?? err).split(/[\\r\\n]/, 1);',
  "  if (err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT') {",
  "    console.log('timeout');",
  '  } else if (',
  "    err?.code === 'ENOENT' ||",
  "    /^(?:browserType\\.launch: )?Executable doesn't exist|\\bENOENT$/.test(message)",
  '  ) {',
  "    console.log('missing');",
  '  } else {',
  "    console.log('unavailable');",
  '  }',
  '} finally {',
  '  await browser?.close().catch(() => {});',
  '}',
].join('\n');

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readEnvCaseInsensitive(sourceEnv, name) {
  if (Object.hasOwn(sourceEnv, name) && sourceEnv[name] !== undefined) {
    return sourceEnv[name];
  }
  const target = name.toUpperCase();
  const key = Object.keys(sourceEnv).find(
    (entry) => entry.toUpperCase() === target && sourceEnv[entry] !== undefined,
  );
  return key === undefined ? undefined : sourceEnv[key];
}

export function buildSanitizedEnv(sourceEnv = process.env) {
  const env = {};
  for (const name of ENV_ALLOWLIST) {
    const value = readEnvCaseInsensitive(sourceEnv, name);
    if (value !== undefined && (name === 'PATH' || value !== '')) {
      env[name] = value;
    }
  }
  env.COREPACK_ENABLE_NETWORK = '0';
  env.COREPACK_ENABLE_AUTO_PIN = '0';
  return env;
}

export function readRequiredPnpm(cwd = process.cwd()) {
  try {
    const manifest = JSON.parse(
      readFileSync(join(cwd, 'package.json'), 'utf8'),
    );
    if (!manifest || typeof manifest !== 'object') {
      return null;
    }
    return getPinnedPnpmPackage(manifest).split('+')[0];
  } catch {
    return null;
  }
}

export function hasTreeFormatterDeclaration(content) {
  const withoutComments = content.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  return /^\s*formatItemName\?:\s*\(/m.test(withoutComments);
}

function checkTreeFormatter(cwd) {
  try {
    const content = readFileSync(join(cwd, TREE_PUBLIC_TYPES_PATH), 'utf8');
    return hasTreeFormatterDeclaration(content);
  } catch {
    return null;
  }
}

export function resolveWindowsCommand(name, pathValue, cwd = process.cwd()) {
  if (!pathValue) return null;
  for (const rawEntry of pathValue.split(';')) {
    const dir = rawEntry
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    if (!dir) continue;
    for (const ext of WINDOWS_EXTENSIONS) {
      const candidate = resolve(cwd, dir, `${name}${ext}`);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

export function buildProbeInvocation(
  name,
  args,
  env,
  { platform = process.platform, cwd = process.cwd() } = {},
) {
  const isAbs =
    isAbsolute(name) || (platform === 'win32' && win32.isAbsolute(name));
  if (platform !== 'win32' || isAbs) {
    return { command: name, args, options: { shell: false } };
  }

  const pathValue = readEnvCaseInsensitive(env, 'PATH');
  const resolved = resolveWindowsCommand(name, pathValue, cwd);
  if (!resolved) return null;

  if (/\.(cmd|bat)$/i.test(resolved)) {
    const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot');
    const comspec =
      readEnvCaseInsensitive(env, 'ComSpec') ||
      (systemRoot ? win32.join(systemRoot, 'System32', 'cmd.exe') : 'cmd.exe');
    const cmdLine = [`"${resolved}"`, ...args].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      options: { shell: false, windowsVerbatimArguments: true },
    };
  }

  return { command: resolved, args, options: { shell: false } };
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n?/g, '\n');
}

export function probe(
  name,
  args,
  pattern,
  {
    cwd = process.cwd(),
    env = buildSanitizedEnv(process.env),
    platform = process.platform,
    spawn = spawnSync,
  } = {},
) {
  const invocation = buildProbeInvocation(name, args, env, { platform, cwd });
  if (!invocation) return 'missing';

  const result = spawn(invocation.command, invocation.args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    ...invocation.options,
  });

  if (result.error?.code === 'ENOENT') return 'missing';
  if (result.error?.code === 'ETIMEDOUT') return 'timeout';
  if (result.error || result.status !== 0) return 'unavailable';

  const stdout = normalizeLineEndings(result.stdout ?? '');
  const stderr = normalizeLineEndings(result.stderr ?? '');
  return (
    stdout.match(pattern)?.[1] ?? stderr.match(pattern)?.[1] ?? 'unavailable'
  );
}

export function collectPreflight({
  cwd = process.cwd(),
  env: sourceEnv = process.env,
  browser = false,
} = {}) {
  const env = buildSanitizedEnv(sourceEnv);
  const disk = statfsSync(cwd);
  const required = readRequiredPnpm(cwd);
  const probeOptions = { cwd, env };

  const pnpmOffline = probe(
    'corepack',
    ['pnpm', '--version'],
    /^(\d+\.\d+\.\d+)$/m,
    probeOptions,
  );
  const browserStatus = browser
    ? probe(
        process.execPath,
        ['--input-type=module', '-e', BROWSER_PROBE_SCRIPT],
        /^(rendered|missing|timeout|unavailable)$/m,
        probeOptions,
      )
    : 'not checked';
  const missingArtifacts = REQUIRED_ARTIFACTS.filter(
    (artifact) => !isFile(join(cwd, artifact)),
  );
  missingArtifacts.push(...findMissingPrerequisiteFiles(cwd));

  return {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    heapMiB: Math.floor(getHeapStatistics().heap_size_limit / 2 ** 20),
    freeGiB: Math.floor((disk.bavail * disk.bsize) / 2 ** 30),
    required,
    pnpmOffline,
    pnpmMatches: required !== null && `pnpm@${pnpmOffline}` === required,
    git: probe(
      'git',
      ['--version'],
      /^git version (\d+\.\d+\.\d+)/m,
      probeOptions,
    ),
    javac: probe('javac', ['-version'], /^javac ([\d.]+)/m, probeOptions),
    maven: probe('mvn', ['-v'], /Apache Maven ([\d.]+)/, probeOptions),
    ripgrep: probe('rg', ['--version'], /^ripgrep ([\d.]+)/m, probeOptions),
    dockerCLI: probe(
      'docker',
      ['--version'],
      /^Docker version ([\d.]+)/m,
      probeOptions,
    ),
    treeFormatterDeclared: checkTreeFormatter(cwd),
    missingArtifacts: [...new Set(missingArtifacts)],
    browser: browserStatus,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let values;
  try {
    ({ values } = parseArgs({
      strict: true,
      allowPositionals: false,
      options: {
        browser: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`worker:preflight: ${message}`);
    console.error('Usage: node scripts/worker-preflight.mjs [--browser]');
    process.exit(2);
  }

  console.log(
    JSON.stringify(collectPreflight({ browser: values.browser }), null, 2),
  );
}
