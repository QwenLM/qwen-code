#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyManagedLocalRuntime } from './managed-local-package.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const SUPPORTED_TARGETS = new Set([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
]);

const USAGE = `Usage: npm run dev:managed-local -- [launcher options] [serve --managed options]

One-command local Managed Agent launcher from a source checkout.
Discovers Java 21, incrementally builds stale Java/JS artifacts, stages a
version-matched managed-runtime directory via scripts/managed-local-package.js,
and launches \`node dist/cli.js serve --managed\`.

Launcher options (before \`--\`):
  --java-home <dir>    Use this Java 21 home (fail-fast if invalid or not Java 21)
  --runtime-dir <dir>  Override staged managed-runtime payload directory
  --skip-java-build    Skip Maven SDK/server builds (reuse existing -exec.jar)
  --skip-js-build      Skip npm run build/bundle (reuse existing dist/cli.js)
  --dry-run            Prepare Java 21, builds, and runtime payload, then exit
  --prepare-only       Alias for --dry-run
  -h, --help           Show this help message

Any other flags (e.g. --port 4180, --managed-data-dir DIR, --open) or anything
after \`--\` are forwarded directly to \`node dist/cli.js serve --managed\`.
`;

export function parseDevLauncherArgs(argv) {
  const options = {
    javaHome: undefined,
    runtimeDir: undefined,
    skipJavaBuild: false,
    skipJsBuild: false,
    dryRun: false,
    help: false,
    passthroughArgs: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      options.passthroughArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--skip-java-build') {
      options.skipJavaBuild = true;
      continue;
    }
    if (arg === '--skip-js-build') {
      options.skipJsBuild = true;
      continue;
    }
    if (arg === '--dry-run' || arg === '--prepare-only') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--java-home') {
      const value = argv[++i];
      if (!value || !value.trim()) {
        throw new Error('--java-home requires a non-empty directory path.');
      }
      options.javaHome = value.trim();
      continue;
    }
    if (arg.startsWith('--java-home=')) {
      const value = arg.slice('--java-home='.length).trim();
      if (!value) {
        throw new Error('--java-home requires a non-empty directory path.');
      }
      options.javaHome = value;
      continue;
    }
    if (arg === '--runtime-dir') {
      const value = argv[++i];
      if (!value || !value.trim()) {
        throw new Error('--runtime-dir requires a non-empty directory path.');
      }
      options.runtimeDir = value.trim();
      continue;
    }
    if (arg.startsWith('--runtime-dir=')) {
      const value = arg.slice('--runtime-dir='.length).trim();
      if (!value) {
        throw new Error('--runtime-dir requires a non-empty directory path.');
      }
      options.runtimeDir = value;
      continue;
    }
    options.passthroughArgs.push(arg);
  }
  return options;
}

export function expandHomePrefix(rawPath, homeDir = os.homedir()) {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function stripJsonComments(input) {
  let out = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (inLineComment) {
      if (ch === '\n' || ch === '\r') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      } else if (ch === '\n' || ch === '\r') {
        out += ch;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

export function parseJavaSpecVersion(output) {
  const match = /^\s*java\.specification\.version\s*=\s*(\S+)\s*$/mu.exec(
    output ?? '',
  );
  return match ? match[1] : undefined;
}

function getSystemSettingsPath({
  env = process.env,
  platform = process.platform,
} = {}) {
  if (env.QWEN_CODE_SYSTEM_SETTINGS_PATH) {
    return env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
  }
  if (platform === 'darwin') {
    return '/Library/Application Support/QwenCode/settings.json';
  }
  return '/etc/qwen-code/settings.json';
}

function getSystemDefaultsPath({
  env = process.env,
  platform = process.platform,
} = {}) {
  if (env.QWEN_CODE_SYSTEM_DEFAULTS_PATH) {
    return env.QWEN_CODE_SYSTEM_DEFAULTS_PATH;
  }
  return path.join(
    path.dirname(getSystemSettingsPath({ env, platform })),
    'system-defaults.json',
  );
}

function getUserSettingsPath({
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const qwenHome = env.QWEN_HOME
    ? path.resolve(expandHomePrefix(env.QWEN_HOME, homeDir))
    : path.join(homeDir, '.qwen');
  return path.join(qwenHome, 'settings.json');
}

const RESERVED_ENV_VAR_NAMES = new Set([
  'SESSION_ID',
  'QWEN_CODE_SESSION_ID',
  'QWEN_SERVER_TOKEN',
  'QWEN_DAEMON_TOKEN',
  'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
  'QWEN_CODE_PRIVATE_ACP_CAPABILITY',
]);

function readSimpleDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const result = {};
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(
        line,
      );
      if (!match) continue;
      let val = match[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/u, '').trim();
      }
      result[match[1]] = val;
    }
  } catch {
    // Ignore unreadable .env files.
  }
  return result;
}

function readHomeDotEnv({ env = process.env, homeDir = os.homedir() } = {}) {
  const qwenHome = env.QWEN_HOME
    ? path.resolve(expandHomePrefix(env.QWEN_HOME, homeDir))
    : path.join(homeDir, '.qwen');
  return {
    ...readSimpleDotEnv(path.join(homeDir, '.env')),
    ...readSimpleDotEnv(path.join(qwenHome, '.env')),
  };
}

/**
 * Mirrors packages/core/src/utils/envVarResolver.ts (`resolveEnvVarsInString`)
 * so `managed.javaHome` expands `$VAR` and `${VAR}` identically in both the
 * launcher and `qwen serve --managed`.
 */
export function resolveEnvVarsInString(
  value,
  env = process.env,
  fallbackEnv = {},
) {
  return value.replace(/\$(?:(\w+)|{([^}]+)})/g, (match, name1, name2) => {
    const varName = name1 || name2;
    if (RESERVED_ENV_VAR_NAMES.has(varName.toUpperCase())) {
      return match;
    }
    if (env && typeof env[varName] === 'string') {
      return env[varName];
    }
    if (fallbackEnv && typeof fallbackEnv[varName] === 'string') {
      return fallbackEnv[varName];
    }
    return match;
  });
}

/**
 * Reads `managed.javaHome` from operator-owned settings scopes only
 * (System > User > SystemDefaults), never from workspace `.qwen/settings.json`.
 */
export function readConfiguredManagedJavaHome({
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const files = [
    { scope: 'system', filePath: getSystemSettingsPath({ env, platform }) },
    { scope: 'user', filePath: getUserSettingsPath({ env, homeDir }) },
    {
      scope: 'systemDefaults',
      filePath: getSystemDefaultsPath({ env, platform }),
    },
  ];
  let cachedHomeDotEnv;
  for (const { scope, filePath } of files) {
    if (!fs.existsSync(filePath)) continue;
    let managed;
    try {
      const rawText = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(stripJsonComments(rawText));
      if (!parsed || typeof parsed !== 'object') continue;
      managed = parsed.managed;
      if (!managed || typeof managed !== 'object') continue;
    } catch {
      // Ignore unreadable/malformed files here; runtime startup reports errors.
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(managed, 'javaHome')) continue;
    const value = managed.javaHome;
    // Match settings deep-merge semantics: a higher-precedence scope defining
    // the key (even as null/empty) overrides lower scopes.
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      throw new Error(
        `Setting "managed.javaHome" in ${filePath} must be a string path.`,
      );
    }
    cachedHomeDotEnv ??= readHomeDotEnv({ env, homeDir });
    const expandedEnv = resolveEnvVarsInString(value, env, cachedHomeDotEnv);
    const trimmed = expandedEnv.trim();
    if (!trimmed) return undefined;
    return {
      javaHome: path.resolve(expandHomePrefix(trimmed, homeDir)),
      scope,
      filePath,
    };
  }
  return undefined;
}

function resolveJavaBinInHome(homePath) {
  const direct = path.join(homePath, 'bin', 'java');
  if (isExecutableFile(direct)) {
    return { javaHome: homePath, javaBin: direct };
  }
  const macNested = path.join(homePath, 'Contents', 'Home', 'bin', 'java');
  if (isExecutableFile(macNested)) {
    return {
      javaHome: path.join(homePath, 'Contents', 'Home'),
      javaBin: macNested,
    };
  }
  return undefined;
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readReleaseJavaVersion(homePath) {
  const releaseFile = path.join(homePath, 'release');
  if (!fs.existsSync(releaseFile)) return undefined;
  try {
    const content = fs.readFileSync(releaseFile, 'utf8');
    return content.match(/^JAVA_VERSION="([^"]+)"$/m)?.[1];
  } catch {
    return undefined;
  }
}

export function probeJavaHome(
  candidateHome,
  { spawnSyncImpl = spawnSync } = {},
) {
  const resolvedHome = path.resolve(candidateHome);
  const found = resolveJavaBinInHome(resolvedHome);
  if (!found) {
    return {
      ok: false,
      javaHome: resolvedHome,
      javaBin: path.join(resolvedHome, 'bin', 'java'),
      reason: 'no executable bin/java',
    };
  }
  let realJavaBin = found.javaBin;
  let realJavaHome = found.javaHome;
  try {
    realJavaBin = fs.realpathSync(found.javaBin);
    realJavaHome = fs.realpathSync(found.javaHome);
  } catch {
    // Keep resolved paths if realpath fails.
  }
  const result = spawnSyncImpl(
    realJavaBin,
    ['-XshowSettings:properties', '-version'],
    {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 64 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    return {
      ok: false,
      javaHome: realJavaHome,
      javaBin: realJavaBin,
      reason: result.error
        ? result.error.message
        : `exited with status ${result.status}`,
    };
  }
  const detectedVersion = parseJavaSpecVersion(
    `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
  );
  if (!detectedVersion) {
    return {
      ok: false,
      javaHome: realJavaHome,
      javaBin: realJavaBin,
      reason: 'could not determine java.specification.version',
    };
  }
  if (detectedVersion !== '21') {
    return {
      ok: false,
      javaHome: realJavaHome,
      javaBin: realJavaBin,
      detectedVersion,
      reason: `Java ${detectedVersion} (need 21)`,
    };
  }
  return {
    ok: true,
    javaHome: realJavaHome,
    javaBin: realJavaBin,
    version: '21',
  };
}

export function collectJavaCandidateHomes({
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  execFileSyncImpl = execFileSync,
} = {}) {
  const candidates = [];
  const seen = new Set();

  const addCandidate = (homePath, source) => {
    if (!homePath) return;
    const resolved = path.resolve(expandHomePrefix(homePath, homeDir));
    let canonical = resolved;
    try {
      canonical = fs.realpathSync(resolved);
    } catch {
      // Non-existent paths are still kept for explicit sources so failures report them.
    }
    if (seen.has(canonical)) return;
    seen.add(canonical);
    candidates.push({ javaHome: resolved, source });
  };

  if (env.JAVA_HOME && env.JAVA_HOME.trim()) {
    addCandidate(env.JAVA_HOME.trim(), 'JAVA_HOME');
  }

  const configured = readConfiguredManagedJavaHome({ env, homeDir, platform });
  if (configured) {
    addCandidate(configured.javaHome, `managed.javaHome (${configured.scope})`);
  }

  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const javaBin = path.resolve(dir, 'java');
    if (!isExecutableFile(javaBin)) continue;
    let realBin = javaBin;
    try {
      realBin = fs.realpathSync(javaBin);
    } catch {
      // Keep original path.
    }
    if (path.basename(path.dirname(realBin)) === 'bin') {
      addCandidate(path.dirname(path.dirname(realBin)), 'PATH');
    }
  }

  if (platform === 'darwin' && isExecutableFile('/usr/libexec/java_home')) {
    try {
      const macHome = execFileSyncImpl('/usr/libexec/java_home', ['-v', '21'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      }).trim();
      if (macHome) addCandidate(macHome, 'macOS java_home');
    } catch {
      // No Java 21 registered with macOS java_home.
    }
  }

  const directHomes =
    platform === 'darwin'
      ? [
          '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
          '/opt/homebrew/opt/openjdk@21',
          '/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
          '/usr/local/opt/openjdk@21',
        ]
      : [];
  for (const homePath of directHomes) {
    if (fs.existsSync(homePath)) {
      addCandidate(homePath, 'discovered');
    }
  }

  const scanRoots = [
    path.join(homeDir, 'opt'),
    path.join(homeDir, '.sdkman', 'candidates', 'java'),
    path.join(homeDir, '.jenv', 'versions'),
    path.join(homeDir, '.asdf', 'installs', 'java'),
    path.join(homeDir, '.mise', 'installs', 'java'),
    path.join(homeDir, '.jdks'),
    '/usr/lib/jvm',
    '/usr/java',
    '/opt/java',
    '/opt',
    ...(platform === 'darwin'
      ? [
          '/Library/Java/JavaVirtualMachines',
          path.join(homeDir, 'Library', 'Java', 'JavaVirtualMachines'),
        ]
      : []),
  ];

  const discovered = [];
  for (const root of scanRoots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    // Sort reverse-lexicographically so newer patch versions (e.g. 21.0.9 > 21.0.1) win first.
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const entryPath = path.join(root, entry.name);
      const found = resolveJavaBinInHome(entryPath);
      if (!found) continue;
      const releaseVersion = readReleaseJavaVersion(found.javaHome);
      if (releaseVersion !== undefined) {
        if (!/^21(?:[.\-+]|$)/u.test(releaseVersion)) continue;
        discovered.push({ javaHome: found.javaHome, priority: 0 });
      } else if (/(?:^|[^0-9])21(?:[^0-9]|$)/u.test(entry.name)) {
        discovered.push({ javaHome: found.javaHome, priority: 1 });
      }
    }
  }

  discovered.sort((a, b) => a.priority - b.priority);
  for (const item of discovered) {
    addCandidate(item.javaHome, 'discovered');
  }

  return candidates;
}

export function resolveJava21Home({
  cliJavaHome,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  probe = probeJavaHome,
  collectCandidates = collectJavaCandidateHomes,
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  if (cliJavaHome) {
    const expanded = path.resolve(expandHomePrefix(cliJavaHome, homeDir));
    const result = probe(expanded);
    if (!result.ok) {
      throw new Error(
        `--java-home ${cliJavaHome} is not a usable Java 21 installation (${result.reason}). Pass a valid Java 21 directory via --java-home.`,
      );
    }
    return { ...result, source: '--java-home' };
  }

  const candidates = collectCandidates({ env, homeDir, platform });
  const failures = [];
  for (const candidate of candidates) {
    const result = probe(candidate.javaHome);
    if (result.ok) {
      if (failures.length > 0) {
        const first = failures[0];
        log(
          `[dev:managed-local] Skipping ${first.source} (${first.javaHome}: ${first.reason}); using Java 21 from ${candidate.source}: ${result.javaHome}`,
        );
      }
      return { ...result, source: candidate.source };
    }
    failures.push({
      source: candidate.source,
      javaHome: result.javaHome,
      reason: result.reason,
    });
  }

  const summary =
    failures.length > 0
      ? ` Checked: ${failures.map((f) => `${f.source}=${f.javaHome} (${f.reason})`).join('; ')}.`
      : ' No Java installations were found.';
  throw new Error(
    `Could not locate a local Java 21 installation.${summary} Install JDK 21 and pass --java-home /path/to/jdk-21, set JAVA_HOME, or configure "managed.javaHome" in ~/.qwen/settings.json.`,
  );
}

export function readMavenProjectVersion(pomPath) {
  const xml = fs
    .readFileSync(pomPath, 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<parent>[\s\S]*?<\/parent>/g, '')
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, '')
    .replace(/<properties>[\s\S]*?<\/properties>/g, '')
    .replace(/<reporting>[\s\S]*?<\/reporting>/g, '')
    .replace(/<repositories>[\s\S]*?<\/repositories>/g, '')
    .replace(/<pluginRepositories>[\s\S]*?<\/pluginRepositories>/g, '');
  const match = xml.match(/<version>\s*([^<\s]+)\s*<\/version>/);
  if (!match) {
    throw new Error(`Could not determine project <version> from ${pomPath}.`);
  }
  const version = match[1];
  if (
    version.includes('${') ||
    !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u.test(version)
  ) {
    throw new Error(
      `Refusing unresolved or invalid Maven project <version> "${version}" in ${pomPath}.`,
    );
  }
  return version;
}

function splitShellArgs(input) {
  if (!input || typeof input !== 'string') return [];
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\') escaped = true;
      else current += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Resolves the effective local Maven repository matching `mvn`'s precedence:
 * `-Dmaven.repo.local` from `MAVEN_ARGS` > `MAVEN_OPTS` > `<localRepository>`
 * in Maven settings (`-s`/`--settings` or `~/.m2/settings.xml`) > `~/.m2/repository`.
 */
export function resolveMavenLocalRepository({
  env = process.env,
  homeDir = os.homedir(),
  cwd = process.cwd(),
} = {}) {
  let repoLocal;
  let settingsFile;
  const parseTokens = (tokens) => {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.startsWith('-Dmaven.repo.local=')) {
        const val = token.slice('-Dmaven.repo.local='.length).trim();
        if (val) repoLocal = val;
      } else if (token === '-s' || token === '--settings') {
        const next = tokens[++i];
        if (next && next.trim()) settingsFile = next.trim();
      } else if (token.startsWith('--settings=')) {
        const val = token.slice('--settings='.length).trim();
        if (val) settingsFile = val;
      }
    }
  };
  parseTokens(splitShellArgs(env.MAVEN_OPTS));
  parseTokens(splitShellArgs(env.MAVEN_ARGS));
  if (repoLocal) {
    return path.resolve(cwd, expandHomePrefix(repoLocal, homeDir));
  }
  const settingsPath = settingsFile
    ? path.resolve(cwd, expandHomePrefix(settingsFile, homeDir))
    : path.join(homeDir, '.m2', 'settings.xml');
  if (fs.existsSync(settingsPath)) {
    try {
      const xml = fs
        .readFileSync(settingsPath, 'utf8')
        .replace(/<!--[\s\S]*?-->/g, '');
      const match = xml.match(
        /<localRepository>\s*([^<]+?)\s*<\/localRepository>/,
      );
      if (match) {
        const expanded = match[1]
          .replace(/\$\{user\.home\}/g, homeDir)
          .replace(/\$\{env\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) =>
            typeof env[k] === 'string' ? env[k] : m,
          )
          .trim();
        if (expanded && !expanded.includes('${')) {
          return path.resolve(cwd, expandHomePrefix(expanded, homeDir));
        }
      }
    } catch {
      // Ignore unreadable settings.xml and fall back to default repository.
    }
  }
  return path.join(homeDir, '.m2', 'repository');
}

export function newestMtimeMs(
  targetPaths,
  {
    skipDirs = new Set([
      'target',
      'node_modules',
      'dist',
      '.git',
      'coverage',
      '.qwen',
    ]),
    skipFile,
  } = {},
) {
  let newest = 0;
  const walk = (currentPath) => {
    let stats;
    try {
      stats = fs.statSync(currentPath);
    } catch {
      return;
    }
    if (stats.isFile()) {
      if (skipFile?.(currentPath)) return;
      if (stats.mtimeMs > newest) newest = stats.mtimeMs;
      return;
    }
    if (!stats.isDirectory()) return;
    let entries;
    try {
      entries = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
      walk(path.join(currentPath, entry.name));
    }
  };
  for (const target of targetPaths) {
    walk(target);
  }
  return newest;
}

export function needsSdkInstall({
  repoRoot,
  sdkDir,
  sdkVersion,
  m2RepoDir,
  stampPath,
}) {
  const m2Jar = path.join(
    m2RepoDir,
    'com',
    'alibaba',
    'qwencode-sdk',
    sdkVersion,
    `qwencode-sdk-${sdkVersion}.jar`,
  );
  if (!fs.existsSync(m2Jar)) {
    return { rebuild: true, reason: `missing ${m2Jar}`, m2Jar };
  }
  const m2JarMtimeMs = fs.statSync(m2Jar).mtimeMs;
  const newestSourceMtimeMs = newestMtimeMs([
    path.join(sdkDir, 'pom.xml'),
    path.join(sdkDir, 'src'),
  ]);
  if (!fs.existsSync(stampPath)) {
    return {
      rebuild: true,
      reason: 'no worktree SDK install stamp (avoiding stale ~/.m2 artifact)',
      m2Jar,
      newestSourceMtimeMs,
    };
  }
  try {
    const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    if (
      stamp.repoRoot !== repoRoot ||
      stamp.sdkVersion !== sdkVersion ||
      stamp.m2RepoDir !== m2RepoDir ||
      stamp.m2JarMtimeMs !== m2JarMtimeMs
    ) {
      return {
        rebuild: true,
        reason: `SDK artifact in ${m2RepoDir} changed outside this worktree`,
        m2Jar,
        newestSourceMtimeMs,
      };
    }
    if (newestSourceMtimeMs > stamp.newestSourceMtimeMs) {
      return {
        rebuild: true,
        reason: 'SDK sources modified since last install',
        m2Jar,
        newestSourceMtimeMs,
      };
    }
    return { rebuild: false, reason: 'up to date', m2Jar, newestSourceMtimeMs };
  } catch {
    return {
      rebuild: true,
      reason: 'unreadable SDK install stamp',
      m2Jar,
      newestSourceMtimeMs,
    };
  }
}

export function needsServerBuild({
  repoRoot,
  serverDir,
  serverJar,
  sdkRebuilt,
}) {
  if (sdkRebuilt) {
    return { rebuild: true, reason: 'sibling Java SDK was rebuilt' };
  }
  if (!fs.existsSync(serverJar)) {
    return { rebuild: true, reason: `missing ${serverJar}` };
  }
  const jarMtimeMs = fs.statSync(serverJar).mtimeMs;
  const watchPaths = [serverDir];
  if (repoRoot) {
    watchPaths.push(
      path.join(
        repoRoot,
        'packages',
        'core',
        'src',
        'managed-runtime',
        'contracts',
      ),
    );
  }
  const newestSourceMtimeMs = newestMtimeMs(watchPaths, {
    skipDirs: new Set([
      'target',
      'verification',
      'distribution',
      'node_modules',
      'dist',
      '.git',
    ]),
  });
  if (newestSourceMtimeMs > jarMtimeMs) {
    return { rebuild: true, reason: 'managed-agent-server sources changed' };
  }
  return { rebuild: false, reason: 'up to date' };
}

const JS_TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

function collectWorkspacePackageDirs(repoRoot) {
  const byName = new Map();
  const registerDir = (dir) => {
    const manifestPath = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestPath)) return;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (typeof manifest.name === 'string' && manifest.name) {
        byName.set(manifest.name, dir);
      }
    } catch {
      // Ignore malformed manifests while collecting watch paths.
    }
  };
  const scan = (rootDir) => {
    let entries;
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(rootDir, entry.name);
      registerDir(dir);
      let children;
      try {
        children = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (child.isDirectory()) registerDir(path.join(dir, child.name));
      }
    }
  };
  scan(path.join(repoRoot, 'packages'));
  scan(path.join(repoRoot, 'integrations'));
  return byName;
}

export function collectCliSourceWatchPaths(repoRoot) {
  const root = path.resolve(repoRoot);
  const basePaths = [
    path.join(root, 'package.json'),
    path.join(root, 'esbuild.config.js'),
    path.join(root, 'scripts', 'copy_bundle_assets.js'),
  ];
  const cliDir = path.join(root, 'packages', 'cli');
  if (!fs.existsSync(path.join(cliDir, 'package.json'))) {
    return [
      ...basePaths,
      path.join(cliDir, 'src'),
      path.join(root, 'packages', 'core', 'src'),
      path.join(root, 'packages', 'acp-bridge', 'src'),
      path.join(root, 'packages', 'web-shell', 'client'),
    ];
  }
  const byName = collectWorkspacePackageDirs(root);
  const visited = new Set();
  const queue = [cliDir];
  const watchPaths = [...basePaths];
  while (queue.length > 0) {
    const dir = queue.shift();
    if (visited.has(dir)) continue;
    visited.add(dir);
    watchPaths.push(dir);
    let manifest;
    try {
      manifest = JSON.parse(
        fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
      );
    } catch {
      continue;
    }
    const deps = {
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
      ...manifest.devDependencies,
    };
    for (const name of Object.keys(deps)) {
      if (!name.startsWith('@qwen-code/')) continue;
      const depDir = byName.get(name);
      if (depDir && !visited.has(depDir)) queue.push(depDir);
    }
  }
  // `npm run build -- --managed --no-java` builds these additional workspace
  // packages and bundles their outputs, so their edits refresh `dist/cli.js`.
  for (const extra of [
    'packages/worker-gateway',
    'integrations/generated-ui',
  ]) {
    const extraDir = path.join(root, extra);
    if (fs.existsSync(extraDir) && !visited.has(extraDir)) {
      watchPaths.push(extraDir);
    }
  }
  return watchPaths;
}

function newestCliSourceMtimeMs(repoRoot) {
  return newestMtimeMs(collectCliSourceWatchPaths(repoRoot), {
    skipDirs: new Set([
      'target',
      'node_modules',
      'dist',
      '.git',
      'coverage',
      '.qwen',
      '__tests__',
      'e2e',
      'generated',
    ]),
    skipFile: (filePath) => {
      const baseName = path.basename(filePath);
      return baseName === 'junit.xml' || JS_TEST_FILE_RE.test(baseName);
    },
  });
}

function defaultJsBuildStampPath(repoRoot) {
  return path.join(
    repoRoot,
    '.qwen',
    'managed-local-dev',
    'js-build-stamp.json',
  );
}

export function needsJsBuild({
  repoRoot,
  cliEntry,
  stampPath = defaultJsBuildStampPath(repoRoot),
}) {
  if (!fs.existsSync(cliEntry)) {
    return { rebuild: true, reason: `missing ${cliEntry}` };
  }
  const cliMtimeMs = fs.statSync(cliEntry).mtimeMs;
  const newestSourceMtimeMs = newestCliSourceMtimeMs(repoRoot);
  if (fs.existsSync(stampPath)) {
    try {
      const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
      if (
        stamp.repoRoot === path.resolve(repoRoot) &&
        stamp.cliEntry === cliEntry &&
        stamp.cliMtimeMs === cliMtimeMs
      ) {
        if (newestSourceMtimeMs > stamp.newestSourceMtimeMs) {
          return {
            rebuild: true,
            reason: 'TypeScript/Web Shell sources changed',
          };
        }
        return { rebuild: false, reason: 'up to date' };
      }
    } catch {
      // Ignore unreadable stamps and fall back to cli.js mtime comparison.
    }
  }
  if (newestSourceMtimeMs > cliMtimeMs) {
    return { rebuild: true, reason: 'TypeScript/Web Shell sources changed' };
  }
  return { rebuild: false, reason: 'up to date' };
}

export function recordJsBuildStamp({
  repoRoot,
  cliEntry,
  stampPath = defaultJsBuildStampPath(repoRoot),
}) {
  if (!fs.existsSync(cliEntry)) return;
  const stamp = {
    repoRoot: path.resolve(repoRoot),
    cliEntry,
    cliMtimeMs: fs.statSync(cliEntry).mtimeMs,
    newestSourceMtimeMs: newestCliSourceMtimeMs(repoRoot),
  };
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`);
}

function sha256File(filePath) {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(filePath))
    .digest('hex');
}

function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  const missing = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      if (error?.code !== 'ENOENT') return resolved;
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isSameOrAncestorDir(candidateDir, targetDir) {
  const rel = path.relative(candidateDir, targetDir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const MANAGED_RUNTIME_PAYLOAD_ENTRIES = new Set([
  'manifest.json',
  'server.jar',
  'jre',
]);

function isRecognizableManagedRuntimeDir(dirPath) {
  const manifestPath = path.join(dirPath, 'manifest.json');
  const jarPath = path.join(dirPath, 'server.jar');
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
    if (entries.length === 0) return false;
    if (!entries.every((name) => MANAGED_RUNTIME_PAYLOAD_ENTRIES.has(name))) {
      return false;
    }
    if (!fs.statSync(manifestPath).isFile() || !fs.statSync(jarPath).isFile()) {
      return false;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return Boolean(
      manifest &&
        typeof manifest === 'object' &&
        manifest.schemaVersion === 1 &&
        typeof manifest.cliVersion === 'string' &&
        typeof manifest.target === 'string' &&
        manifest.javaMajor === 21 &&
        typeof manifest.serverSha256 === 'string',
    );
  } catch {
    return false;
  }
}

export function stageManagedRuntime({
  serverJar,
  runtimeDir,
  version,
  target,
  repoRoot = REPO_ROOT,
  homeDir = os.homedir(),
}) {
  const destination = path.resolve(runtimeDir);
  const canonicalDest = canonicalizePath(destination);
  const canonicalRepoRoot = canonicalizePath(repoRoot);
  const canonicalHomeDir = canonicalizePath(homeDir);
  if (
    canonicalDest === path.parse(canonicalDest).root ||
    isSameOrAncestorDir(canonicalDest, canonicalRepoRoot) ||
    isSameOrAncestorDir(canonicalDest, canonicalHomeDir)
  ) {
    throw new Error(
      `Refusing to stage managed-runtime into protected or ancestor directory: ${destination}. Pass a dedicated subdirectory via --runtime-dir.`,
    );
  }
  const jarSha256 = sha256File(serverJar);
  const manifestPath = path.join(destination, 'manifest.json');
  const stagedJarPath = path.join(destination, 'server.jar');
  let destinationExists = false;
  let destinationIsSymlink = false;
  try {
    const lstat = fs.lstatSync(destination);
    destinationExists = true;
    destinationIsSymlink = lstat.isSymbolicLink();
    let targetStats;
    try {
      targetStats = fs.statSync(destination);
    } catch {
      throw new Error(
        `Refusing to overwrite broken symlink or inaccessible path with managed-runtime: ${destination}.`,
      );
    }
    if (!targetStats.isDirectory()) {
      throw new Error(
        `Refusing to overwrite non-directory path with managed-runtime: ${destination}.`,
      );
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (
    destinationExists &&
    !destinationIsSymlink &&
    isRecognizableManagedRuntimeDir(destination)
  ) {
    try {
      const existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (
        existing.schemaVersion === 1 &&
        existing.cliVersion === version &&
        existing.target === target &&
        existing.javaMajor === 21 &&
        existing.javaSource === 'system' &&
        existing.serverSha256 === jarSha256 &&
        sha256File(stagedJarPath) === jarSha256
      ) {
        return { manifest: existing, runtimeDir: destination, reused: true };
      }
    } catch {
      // Restage if existing payload cannot be read.
    }
  }

  if (destinationExists) {
    const entries = fs.readdirSync(destination);
    const replaceable =
      entries.length === 0 || isRecognizableManagedRuntimeDir(destination);
    if (!replaceable) {
      throw new Error(
        `Refusing to overwrite existing non-runtime directory: ${destination}. Pass a dedicated, empty directory or existing managed-runtime payload via --runtime-dir.`,
      );
    }
  }

  const parentDir = path.dirname(destination);
  fs.mkdirSync(parentDir, { recursive: true });
  const tempDir = fs.mkdtempSync(
    path.join(parentDir, `.managed-runtime-stage-`),
  );
  try {
    const manifest = copyManagedLocalRuntime({
      destination: tempDir,
      serverJar,
      version,
      target,
      runtime: 'node',
    });
    fs.rmSync(destination, { recursive: true, force: true });
    fs.renameSync(tempDir, destination);
    return { manifest, runtimeDir: destination, reused: false };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function runStepCommand(command, args, { cwd, env }) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    throw new Error(
      `Failed to run ${command} ${args.join(' ')}: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Command exited with status ${result.status}: ${command} ${args.join(' ')}`,
    );
  }
}

export async function runManagedLocalDev(
  argv = process.argv.slice(2),
  {
    repoRoot = REPO_ROOT,
    env = process.env,
    homeDir = os.homedir(),
    platform = process.platform,
    arch = process.arch,
    nodeExecPath = process.execPath,
    nodeVersion = process.versions.node,
    isBun = 'bun' in process.versions,
    runCommand = runStepCommand,
    spawnServer = spawn,
    resolveJava = resolveJava21Home,
    stageRuntime = stageManagedRuntime,
    log = (line) => process.stderr.write(`${line}\n`),
    writeStdout = (text) => process.stdout.write(text),
  } = {},
) {
  const parsed = parseDevLauncherArgs(argv);
  if (parsed.help) {
    writeStdout(USAGE);
    return { exitCode: 0, help: true };
  }

  const target = `${platform}-${arch}`;
  if (!SUPPORTED_TARGETS.has(target)) {
    throw new Error(
      `dev:managed-local requires native Linux/macOS (arm64/x64); current target is ${target}.`,
    );
  }
  if (isBun || Number(nodeVersion.split('.')[0]) < 22) {
    throw new Error(
      'dev:managed-local requires Node.js 22 or newer; Bun is unsupported.',
    );
  }

  const packageVersion = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  ).version;
  // Match packages/cli/src/utils/version.ts (`process.env['CLI_VERSION'] || pkgJson?.version`)
  // so the staged manifest matches what the spawned CLI resolves.
  const cliVersion = env.CLI_VERSION || packageVersion;
  if (
    typeof cliVersion !== 'string' ||
    !cliVersion.trim() ||
    /[\\/]/u.test(cliVersion) ||
    cliVersion === '.' ||
    cliVersion === '..'
  ) {
    throw new Error(
      `Invalid CLI version "${String(cliVersion)}". Set a valid version or unset CLI_VERSION.`,
    );
  }
  const java = resolveJava({
    cliJavaHome: parsed.javaHome,
    env,
    homeDir,
    platform,
    log,
  });
  log(`[dev:managed-local] Using Java 21 (${java.source}): ${java.javaHome}`);

  const javaPathPrefix = path.join(java.javaHome, 'bin');
  const buildEnv = {
    ...env,
    JAVA_HOME: java.javaHome,
    PATH: env.PATH
      ? `${javaPathPrefix}${path.delimiter}${env.PATH}`
      : javaPathPrefix,
  };

  const sdkDir = path.join(repoRoot, 'packages', 'sdk-java', 'qwencode');
  const serverDir = path.join(repoRoot, 'packages', 'managed-agent-server');
  const sdkVersion = readMavenProjectVersion(path.join(sdkDir, 'pom.xml'));
  const serverVersion = readMavenProjectVersion(
    path.join(serverDir, 'pom.xml'),
  );
  const serverJar = path.join(
    serverDir,
    'server-local',
    'target',
    `qwen-managed-agent-server-local-${serverVersion}-exec.jar`,
  );
  const devStateDir = path.join(repoRoot, '.qwen', 'managed-local-dev');
  const stampPath = path.join(devStateDir, 'sdk-java-stamp.json');
  const m2RepoDir = resolveMavenLocalRepository({
    env: buildEnv,
    homeDir,
    cwd: repoRoot,
  });

  let sdkRebuilt = false;
  if (parsed.skipJavaBuild) {
    if (!fs.existsSync(serverJar)) {
      throw new Error(
        `--skip-java-build was passed, but ${serverJar} does not exist. Re-run without --skip-java-build.`,
      );
    }
    log(`[dev:managed-local] Skipping Java build; reusing ${serverJar}`);
  } else {
    const sdkCheck = needsSdkInstall({
      repoRoot,
      sdkDir,
      sdkVersion,
      m2RepoDir,
      stampPath,
    });
    if (sdkCheck.rebuild) {
      log(
        `[dev:managed-local] Installing sibling Java SDK (${sdkCheck.reason})...`,
      );
      runCommand(
        'mvn',
        [
          '--batch-mode',
          '--no-transfer-progress',
          '-f',
          path.join(sdkDir, 'pom.xml'),
          'install',
          '-DskipTests',
          '-Dgpg.skip=true',
          '-Dmaven.javadoc.skip=true',
        ],
        { cwd: repoRoot, env: buildEnv },
      );
      const installedMtime = fs.existsSync(sdkCheck.m2Jar)
        ? fs.statSync(sdkCheck.m2Jar).mtimeMs
        : Date.now();
      fs.mkdirSync(devStateDir, { recursive: true });
      fs.writeFileSync(
        stampPath,
        `${JSON.stringify(
          {
            repoRoot,
            sdkVersion,
            m2RepoDir,
            m2JarMtimeMs: installedMtime,
            newestSourceMtimeMs: newestMtimeMs([
              path.join(sdkDir, 'pom.xml'),
              path.join(sdkDir, 'src'),
            ]),
          },
          null,
          2,
        )}\n`,
      );
      sdkRebuilt = true;
    } else {
      log(
        `[dev:managed-local] Reusing up-to-date sibling Java SDK in ${m2RepoDir}`,
      );
    }

    const serverCheck = needsServerBuild({
      repoRoot,
      serverDir,
      serverJar,
      sdkRebuilt,
    });
    if (serverCheck.rebuild) {
      log(
        `[dev:managed-local] Packaging Managed Agent server JAR (${serverCheck.reason})...`,
      );
      const mavenServerEnv = Object.fromEntries(
        Object.entries(buildEnv).filter(([key]) => {
          const canonical = key.replace(/[._-]/g, '').toUpperCase();
          return (
            !canonical.startsWith('QWENMANAGEDAGENT') &&
            !canonical.startsWith('SPRING') &&
            !canonical.startsWith('MANAGEMENT') &&
            !canonical.startsWith('SERVER') &&
            !canonical.startsWith('OTEL') &&
            canonical !== 'JAVATOOLOPTIONS' &&
            canonical !== 'JDKJAVAOPTIONS' &&
            canonical !== 'JAVAOPTIONS'
          );
        }),
      );
      runCommand(
        'mvn',
        [
          '--batch-mode',
          '--no-transfer-progress',
          '-f',
          path.join(serverDir, 'pom.xml'),
          '-pl',
          'server-local',
          '-am',
          '-Pmanaged-local-aot',
          'package',
          '-DskipTests',
          '-Dcheckstyle.skip=true',
          '-Dspotbugs.skip=true',
        ],
        { cwd: repoRoot, env: mavenServerEnv },
      );
      if (fs.existsSync(serverJar)) {
        const now = new Date();
        fs.utimesSync(serverJar, now, now);
      }
    } else {
      log(`[dev:managed-local] Reusing up-to-date server JAR: ${serverJar}`);
    }
    if (!fs.existsSync(serverJar)) {
      throw new Error(
        `Expected packaged Managed Agent server JAR at ${serverJar} after Maven build.`,
      );
    }
  }

  const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
  const jsStampPath = path.join(devStateDir, 'js-build-stamp.json');
  if (parsed.skipJsBuild) {
    if (!fs.existsSync(cliEntry)) {
      throw new Error(
        `--skip-js-build was passed, but ${cliEntry} does not exist. Re-run without --skip-js-build or run \`npm run build && npm run bundle\`.`,
      );
    }
    log(`[dev:managed-local] Skipping JS build; reusing ${cliEntry}`);
  } else {
    const jsCheck = needsJsBuild({
      repoRoot,
      cliEntry,
      stampPath: jsStampPath,
    });
    if (jsCheck.rebuild) {
      log(
        `[dev:managed-local] Building and bundling CLI (${jsCheck.reason})...`,
      );
      runCommand('npm', ['run', 'build', '--', '--managed', '--no-java'], {
        cwd: repoRoot,
        env: buildEnv,
      });
      recordJsBuildStamp({
        repoRoot,
        cliEntry,
        stampPath: jsStampPath,
      });
    } else {
      log(`[dev:managed-local] Reusing up-to-date CLI bundle: ${cliEntry}`);
    }
  }

  const runtimeDir = parsed.runtimeDir
    ? path.resolve(expandHomePrefix(parsed.runtimeDir, homeDir))
    : path.join(devStateDir, 'managed-runtime', cliVersion, target);

  const staged = stageRuntime({
    serverJar,
    runtimeDir,
    version: cliVersion,
    target,
    repoRoot,
    homeDir,
  });
  log(
    `[dev:managed-local] Managed runtime ${staged.reused ? 'reused' : 'staged'} at ${staged.runtimeDir} (cli=${cliVersion}, sha256=${staged.manifest.serverSha256.slice(0, 12)}...)`,
  );

  const launchArgs = [
    cliEntry,
    'serve',
    '--managed',
    ...parsed.passthroughArgs,
  ];
  const launchEnv = {
    ...buildEnv,
    QWEN_MANAGED_LOCAL_RUNTIME_DIR: staged.runtimeDir,
  };

  const redactedLaunchArgs = [];
  for (let i = 0; i < launchArgs.length; i += 1) {
    const arg = launchArgs[i];
    if (arg === '--managed-db-password' || arg === '--token') {
      redactedLaunchArgs.push(arg);
      if (i + 1 < launchArgs.length) {
        redactedLaunchArgs.push('[REDACTED]');
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--managed-db-password=')) {
      redactedLaunchArgs.push('--managed-db-password=[REDACTED]');
      continue;
    }
    if (arg.startsWith('--token=')) {
      redactedLaunchArgs.push('--token=[REDACTED]');
      continue;
    }
    redactedLaunchArgs.push(arg);
  }

  if (parsed.dryRun) {
    const plan = {
      cliVersion,
      target,
      javaHome: java.javaHome,
      javaBin: java.javaBin,
      javaSource: java.source,
      serverJar,
      runtimeDir: staged.runtimeDir,
      serverSha256: staged.manifest.serverSha256,
      cliEntry,
      command: [nodeExecPath, ...redactedLaunchArgs],
    };
    writeStdout(`${JSON.stringify(plan, null, 2)}\n`);
    return { exitCode: 0, dryRun: true, plan };
  }

  log(
    `[dev:managed-local] Starting: ${path.basename(nodeExecPath)} ${redactedLaunchArgs.join(' ')}`,
  );
  return await new Promise((resolve, reject) => {
    const child = spawnServer(nodeExecPath, launchArgs, {
      cwd: repoRoot,
      env: launchEnv,
      stdio: 'inherit',
    });
    const forward = (signal) => {
      if (!child.killed) child.kill(signal);
    };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    const cleanup = () => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
    };
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('exit', (code, signal) => {
      cleanup();
      if (signal) {
        resolve({ exitCode: 128, signal });
        return;
      }
      resolve({ exitCode: code ?? 0 });
    });
  });
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runManagedLocalDev()
    .then((result) => {
      process.exitCode = result.exitCode;
    })
    .catch((error) => {
      process.stderr.write(
        `[dev:managed-local] Error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
