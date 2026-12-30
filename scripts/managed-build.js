/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  expandHomePrefix,
  resolveMavenLocalRepository,
} from './managed-maven.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(__dirname, '..');

export const MANAGED_BUILD_STAMP_RELATIVE_PATH = path.join(
  '.qwen',
  'cache',
  'managed-build-stamps.json',
);

export const MANAGED_BUILD_STAMPS_VERSION = 2;

// Global inputs whose changes affect every compiled/bundled Managed stage:
// root workspace configs/dependency graph plus the shared build recipes that
// live outside packages/*.
export const GLOBAL_BUILD_INPUT_PATHS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  '.npmrc',
  '.pnpmfile.mjs',
  'scripts/build.js',
  'scripts/managed-build.js',
  'scripts/managed-maven.js',
  'scripts/build_package.js',
  'scripts/copy_files.js',
  'patches',
  'esbuild.config.js',
];

export const OPENAPI_SPEC_RELATIVE_PATH = path.join(
  'packages',
  'managed-agent-server',
  'contracts',
  'src',
  'main',
  'resources',
  'openapi',
  'managed-agent-public-api.openapi.json',
);

export const GENERATED_API_RELATIVE_PATH = path.join(
  'packages',
  'web-shell',
  'client',
  'components',
  'managed',
  'generated',
  'managed-agent-api.ts',
);

const OPENAPI_GENERATOR_RELATIVE_PATH = path.join(
  'packages',
  'web-shell',
  'scripts',
  'generate-managed-agent-api.mjs',
);

const MANAGED_FAST_TS_WORKSPACES = [
  '@qwen-code/network-policy',
  '@qwen-code/acp-protocol',
  '@qwen-code/audio-capture',
  '@qwen-code/worker-gateway',
  '@qwen-code/channel-base',
  '@qwen-code/channel-dingtalk',
  '@qwen-code/channel-dws',
  '@qwen-code/channel-email',
  '@qwen-code/channel-feishu',
  '@qwen-code/channel-generic-webhook',
  '@qwen-code/channel-github',
  '@qwen-code/channel-gitlab',
  '@qwen-code/channel-qqbot',
  '@qwen-code/channel-telegram',
  '@qwen-code/channel-wecom',
  '@qwen-code/channel-weixin',
];

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-managed-host',
  'target',
  'coverage',
]);

const DEFAULT_IGNORED_FILES = new Set([
  '.DS_Store',
  '.last_build',
  'junit.xml',
]);

const TEST_FILE_RE = /\.(?:test|spec)\.(?:d\.)?[cm]?[jt]sx?$/;
const JAVA_TEST_DIR_RE = /(?:^|\/)src\/test(?:\/|$)/;

const MANAGED_MODIFIER_FLAGS = new Set([
  '--no-java',
  '--no-web',
  '--no-bundle',
  '--verify-java',
]);

const MANAGED_BUILD_USAGE =
  'Usage: node scripts/build.js --managed [--managed-host] [--no-java] [--no-web] [--no-bundle] [--verify-java] [--force]\n' +
  '   or: node scripts/build.js --managed-host [--force]';

export function parseManagedBuildArgs(argv) {
  const flags = new Set(argv);
  const managed = flags.has('--managed');
  const managedHost = flags.has('--managed-host');
  const hasManagedModifier = argv.some(
    (arg) => MANAGED_MODIFIER_FLAGS.has(arg) || arg === '--force',
  );

  if (!managed && !managedHost) {
    if (hasManagedModifier) {
      throw new Error(
        `Managed build modifiers require --managed (or --managed-host with --force).\n${MANAGED_BUILD_USAGE}`,
      );
    }
    return null;
  }

  if (flags.has('--cli-only') || flags.has('--preflight')) {
    throw new Error(
      `--managed/--managed-host cannot be combined with --cli-only or --preflight.\n${MANAGED_BUILD_USAGE}`,
    );
  }

  if (flags.has('--verify-java') && flags.has('--no-java')) {
    throw new Error(
      `--verify-java cannot be combined with --no-java.\n${MANAGED_BUILD_USAGE}`,
    );
  }

  const allowed = new Set([
    '--managed',
    '--managed-host',
    '--force',
    ...(managed ? MANAGED_MODIFIER_FLAGS : []),
  ]);
  for (const arg of argv) {
    if (!allowed.has(arg)) {
      throw new Error(
        `Unsupported option for managed build: ${arg}\n${MANAGED_BUILD_USAGE}`,
      );
    }
  }

  return {
    managed,
    managedHost,
    noJava: flags.has('--no-java'),
    noWeb: flags.has('--no-web'),
    noBundle: flags.has('--no-bundle'),
    verifyJava: flags.has('--verify-java'),
    force: flags.has('--force'),
  };
}

export function parseMavenProjectVersion(pomXml, artifactId) {
  const escaped = artifactId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = pomXml.match(
    new RegExp(
      `<artifactId>\\s*${escaped}\\s*</artifactId>\\s*(?:<packaging>[^<]*</packaging>\\s*)?<version>\\s*([^<]*?\\S)\\s*</version>`,
      'u',
    ),
  );
  if (!match) {
    throw new Error(
      `Could not read <version> for <artifactId>${artifactId}</artifactId>.`,
    );
  }
  return match[1];
}

export function parseJavaMajorVersion(output) {
  const match = output.match(
    /^\s*java\.specification\.version\s*=\s*(\d+)\s*$/mu,
  );
  return match ? Number(match[1]) : undefined;
}

export function parseMavenVersion(output) {
  const match = output.match(/Apache Maven\s+(\d+)\.(\d+)\.(\d+)/u);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

export function parseMavenJavaMajorVersion(output) {
  const match = output.match(/Java version:\s*(\d+)(?:[.\-+_]|$)/mu);
  return match ? Number(match[1]) : undefined;
}

export function isMavenVersionSupported(version, minimum = [3, 8, 9]) {
  if (!version) return false;
  const current = [version.major, version.minor, version.patch];
  for (let i = 0; i < 3; i += 1) {
    if (current[i] > minimum[i]) return true;
    if (current[i] < minimum[i]) return false;
  }
  return true;
}

function normalizePosixRelative(root, targetPath) {
  return path.relative(root, targetPath).split(path.sep).join('/');
}

function shouldSkipPath(relPosix, excludePrefixes, excludeFileRe) {
  for (const prefix of excludePrefixes) {
    if (relPosix === prefix || relPosix.startsWith(`${prefix}/`)) return true;
  }
  if (excludeFileRe && excludeFileRe.test(relPosix)) return true;
  return false;
}

export function computeInputsDigest(
  root,
  relativeEntries,
  { ignoreDirs = DEFAULT_IGNORED_DIRS, excludePaths = [], excludeFileRe } = {},
) {
  const excludePrefixes = excludePaths.map((p) =>
    p.split(/[\\/]/).join('/').replace(/\/+$/, ''),
  );
  const items = [];

  const visit = (absPath, isRootEntry) => {
    let lst;
    try {
      lst = lstatSync(absPath);
    } catch {
      return;
    }
    const relPosix = normalizePosixRelative(root, absPath);
    if (relPosix && shouldSkipPath(relPosix, excludePrefixes, excludeFileRe)) {
      return;
    }
    if (lst.isSymbolicLink()) {
      items.push({
        kind: 'symlink',
        relPosix,
        target: readlinkSync(absPath),
        mtimeMs: lst.mtimeMs,
      });
      return;
    }
    if (lst.isDirectory()) {
      const base = path.basename(absPath);
      if (!isRootEntry && relPosix && ignoreDirs.has(base)) return;
      const children = readdirSync(absPath).sort();
      for (const child of children) {
        if (
          DEFAULT_IGNORED_FILES.has(child) ||
          child.endsWith('.tsbuildinfo')
        ) {
          continue;
        }
        visit(path.join(absPath, child), false);
      }
      return;
    }
    if (lst.isFile()) {
      const base = path.basename(absPath);
      if (DEFAULT_IGNORED_FILES.has(base) || base.endsWith('.tsbuildinfo')) {
        return;
      }
      items.push({ kind: 'file', relPosix, absPath, mtimeMs: lst.mtimeMs });
    }
  };

  for (const entry of [...relativeEntries].sort()) {
    visit(path.resolve(root, entry), true);
  }

  items.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
  const hash = createHash('sha256');
  let newestMtimeMs = 0;
  let newestFile;
  for (const item of items) {
    if (item.mtimeMs > newestMtimeMs) {
      newestMtimeMs = item.mtimeMs;
      newestFile = item.relPosix;
    }
    hash.update(item.kind);
    hash.update('\0');
    hash.update(item.relPosix);
    hash.update('\0');
    if (item.kind === 'symlink') {
      hash.update(item.target);
    } else {
      hash.update(readFileSync(item.absPath));
    }
    hash.update('\0');
  }
  return {
    digest: hash.digest('hex'),
    count: items.length,
    newestMtimeMs,
    newestFile,
  };
}

export function computeManagedJavaSourceDigest(root) {
  return computeInputsDigest(
    root,
    [
      'packages/sdk-java/qwencode',
      'packages/managed-agent-server',
      'packages/core/src/managed-runtime/contracts',
    ],
    {
      excludePaths: ['packages/managed-agent-server/verification'],
      excludeFileRe: JAVA_TEST_DIR_RE,
    },
  );
}

export function computeGlobalBuildDigest(root) {
  return computeInputsDigest(root, GLOBAL_BUILD_INPUT_PATHS).digest;
}

function extractImportSpecifiers(filePath, sourceText) {
  // build.js validates flags before preflight can install workspace dependencies.
  const ts = require('typescript');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
  );
  const specifiers = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function resolveCoreExportTargets(root, exportsMap, subpath, jsOnly = false) {
  const key = subpath ? `./${subpath}` : '.';
  const targets = [];
  const addTarget = (entry) => {
    if (typeof entry === 'string') {
      targets.push(entry);
    } else if (entry && typeof entry === 'object') {
      if (typeof entry.import === 'string') targets.push(entry.import);
      if (!jsOnly && typeof entry.types === 'string') {
        targets.push(entry.types);
      }
    }
  };
  if (Object.prototype.hasOwnProperty.call(exportsMap, key)) {
    addTarget(exportsMap[key]);
  } else if (subpath) {
    let bestPattern;
    for (const pattern of Object.keys(exportsMap)) {
      const starIndex = pattern.indexOf('*');
      if (starIndex === -1) continue;
      const prefix = pattern.slice(0, starIndex);
      const suffix = pattern.slice(starIndex + 1);
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
      if (key.length < prefix.length + suffix.length) continue;
      if (
        !bestPattern ||
        prefix.length > bestPattern.prefixLength ||
        (prefix.length === bestPattern.prefixLength &&
          suffix.length > bestPattern.suffixLength)
      ) {
        bestPattern = {
          prefix,
          suffix,
          prefixLength: prefix.length,
          suffixLength: suffix.length,
          entry: exportsMap[pattern],
        };
      }
    }
    if (bestPattern) {
      const capture = key.slice(
        bestPattern.prefix.length,
        key.length - bestPattern.suffix.length,
      );
      const expand = (entry) => {
        if (typeof entry === 'string') return entry.replaceAll('*', capture);
        if (entry && typeof entry === 'object') {
          return {
            ...(typeof entry.import === 'string'
              ? { import: entry.import.replaceAll('*', capture) }
              : {}),
            ...(typeof entry.types === 'string'
              ? { types: entry.types.replaceAll('*', capture) }
              : {}),
          };
        }
        return entry;
      };
      const expanded = expand(bestPattern.entry);
      addTarget(expanded);
      if (!jsOnly) {
        const addTypeSibling = (target) => {
          if (typeof target === 'string' && target.endsWith('.js')) {
            targets.push(target.replace(/\.js$/, '.d.ts'));
          }
        };
        if (typeof expanded === 'string') {
          addTypeSibling(expanded);
        } else if (
          expanded &&
          typeof expanded === 'object' &&
          typeof expanded.import === 'string' &&
          typeof expanded.types !== 'string'
        ) {
          addTypeSibling(expanded.import);
        }
      }
    } else {
      const jsRel = `./dist/src/${subpath}`;
      targets.push(jsRel);
      if (!jsOnly && jsRel.endsWith('.js')) {
        targets.push(jsRel.replace(/\.js$/, '.d.ts'));
      }
    }
  }
  const existing = [];
  for (const target of targets) {
    if (jsOnly && !/\.[cm]?js$/u.test(target)) continue;
    const normalized = path.posix.join(
      'packages/core',
      target.replace(/^\.\//, ''),
    );
    if (!normalized.startsWith('packages/core/dist/')) continue;
    if (existsSync(path.resolve(root, normalized))) {
      existing.push(normalized);
    }
  }
  return existing;
}

function resolveRelativeCoreDistJs(root, fromAbsPath, specifier) {
  const coreDistRoot = path.resolve(root, 'packages', 'core', 'dist');
  const base = path.resolve(path.dirname(fromAbsPath), specifier);
  const candidates = /\.[cm]?js$/u.test(base)
    ? [base]
    : [base, `${base}.js`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    const relToCoreDist = path.relative(coreDistRoot, candidate);
    if (
      !relToCoreDist ||
      relToCoreDist.startsWith('..') ||
      path.isAbsolute(relToCoreDist)
    ) {
      continue;
    }
    try {
      if (statSync(candidate).isFile() && /\.[cm]?js$/u.test(candidate)) {
        return normalizePosixRelative(root, candidate);
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

export function resolveCoreDistImports(root, sourceDirRelative) {
  const coreManifestPath = path.join(root, 'packages', 'core', 'package.json');
  if (!existsSync(coreManifestPath)) return [];
  const coreManifest = JSON.parse(readFileSync(coreManifestPath, 'utf8'));
  const exportsMap = coreManifest.exports ?? {};
  const sourceRoot = path.resolve(root, sourceDirRelative);
  if (!existsSync(sourceRoot)) return [];

  const specifiers = new Set();
  const scan = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === 'e2e'
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(full);
      } else if (
        entry.isFile() &&
        /\.[cm]?[jt]sx?$/.test(entry.name) &&
        !TEST_FILE_RE.test(entry.name)
      ) {
        const text = readFileSync(full, 'utf8');
        if (!text.includes('@qwen-code/qwen-code-core')) continue;
        for (const specifier of extractImportSpecifiers(full, text)) {
          if (specifier === '@qwen-code/qwen-code-core') {
            specifiers.add('');
          } else if (specifier.startsWith('@qwen-code/qwen-code-core/')) {
            specifiers.add(
              specifier.slice('@qwen-code/qwen-code-core/'.length),
            );
          }
        }
      }
    }
  };
  scan(sourceRoot);

  const distFiles = new Set();
  const jsQueue = [];
  const visitedJs = new Set();

  const enqueueJs = (relPosix) => {
    if (!/\.[cm]?js$/u.test(relPosix) || visitedJs.has(relPosix)) return;
    visitedJs.add(relPosix);
    jsQueue.push(relPosix);
  };

  for (const subpath of specifiers) {
    for (const resolved of resolveCoreExportTargets(
      root,
      exportsMap,
      subpath,
      false,
    )) {
      distFiles.add(resolved);
      enqueueJs(resolved);
    }
  }

  // Walk the runtime (.js) import closure of seeded core modules so edits to
  // transitive-only core files (e.g. auth-type.js, runtimeModelPrefix.js)
  // invalidate downstream bundles without pulling in .d.ts type graphs.
  while (jsQueue.length > 0) {
    const currentRel = jsQueue.shift();
    const currentAbs = path.resolve(root, currentRel);
    let source;
    try {
      source = readFileSync(currentAbs, 'utf8');
    } catch {
      continue;
    }
    for (const spec of extractImportSpecifiers(currentAbs, source)) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const nextRel = resolveRelativeCoreDistJs(root, currentAbs, spec);
        if (nextRel) {
          distFiles.add(nextRel);
          enqueueJs(nextRel);
        }
      } else if (
        spec === '@qwen-code/qwen-code-core' ||
        spec.startsWith('@qwen-code/qwen-code-core/')
      ) {
        const sub = spec
          .slice('@qwen-code/qwen-code-core'.length)
          .replace(/^\//, '');
        for (const nextRel of resolveCoreExportTargets(
          root,
          exportsMap,
          sub,
          true,
        )) {
          distFiles.add(nextRel);
          enqueueJs(nextRel);
        }
      }
    }
  }

  return [...distFiles].sort();
}

export function computeOutputsStatSignature(root, outputRoots) {
  const entries = [];
  const visit = (absPath) => {
    let lst;
    try {
      lst = lstatSync(absPath);
    } catch {
      return;
    }
    const base = path.basename(absPath);
    if (DEFAULT_IGNORED_FILES.has(base) || base.endsWith('.tsbuildinfo')) {
      return;
    }
    const relPosix = normalizePosixRelative(root, absPath);
    if (lst.isSymbolicLink()) {
      entries.push(`l\0${relPosix}\0${readlinkSync(absPath)}`);
      return;
    }
    if (lst.isDirectory()) {
      for (const child of readdirSync(absPath).sort()) {
        visit(path.join(absPath, child));
      }
      return;
    }
    if (lst.isFile()) {
      entries.push(`f\0${relPosix}\0${lst.size}\0${lst.mtimeMs}`);
    }
  };
  for (const outputRoot of [...outputRoots].sort()) {
    visit(path.resolve(root, outputRoot));
  }
  entries.sort();
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry);
    hash.update('\n');
  }
  return hash.digest('hex');
}

export function readBuildStamps(stampPath) {
  if (!existsSync(stampPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(stampPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeBuildStamps(stampPath, stamps) {
  mkdirSync(path.dirname(stampPath), { recursive: true });
  const tempPath = `${stampPath}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(stamps, null, 2)}\n`, 'utf8');
  renameSync(tempPath, stampPath);
}

function allOutputsExist(root, relativeOutputs) {
  return relativeOutputs.every((rel) => existsSync(path.resolve(root, rel)));
}

function isExecutableFile(candidate, platform = process.platform) {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveJavaExecutable(
  env = process.env,
  platform = process.platform,
) {
  const binary = platform === 'win32' ? 'java.exe' : 'java';
  const javaHome = env['JAVA_HOME']?.trim();
  if (javaHome) {
    const candidate = path.resolve(javaHome, 'bin', binary);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  const pathKey =
    platform === 'win32'
      ? Object.keys(env).find((key) => key.toUpperCase() === 'PATH')
      : 'PATH';
  const pathVal = (pathKey ? env[pathKey] : '') ?? '';
  for (const entry of pathVal.split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = path.resolve(dir, binary);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return undefined;
}

export function withHeapLimit(env = process.env, megabytes = 4096) {
  const existing = env['NODE_OPTIONS']?.trim() ?? '';
  if (/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s)/u.test(existing)) {
    return env;
  }
  const heapFlag = `--max-old-space-size=${megabytes}`;
  return {
    ...env,
    NODE_OPTIONS: existing ? `${existing} ${heapFlag}` : heapFlag,
  };
}

export function scrubManagedMavenEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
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
}

const WINDOWS_SHELL_COMMANDS = new Set(['corepack', 'npm', 'npx', 'mvn']);

/**
 * Quotes arguments for Windows `.cmd` shims invoked through `cmd.exe`.
 * cmd.exe toggles quote state on every `"` (it does not honor `\"`) and
 * expands `%VAR%` even inside quotes, so callers must only pass fixed flags
 * or filesystem paths (which cannot contain double quotes) here. Do not route
 * untrusted input through this helper without caret-escaping cmd
 * metacharacters or spawning the shim directly.
 */
export function quoteWindowsShellArg(arg) {
  const value = String(arg);
  if (!value) return '""';
  if (!/[\s"&|<>^()%!]/u.test(value)) return value;
  const escaped = value
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/u, '$1$1');
  return `"${escaped}"`;
}

export function resolveSpawnInvocation(
  command,
  args,
  platform = process.platform,
) {
  if (platform !== 'win32' || !WINDOWS_SHELL_COMMANDS.has(command)) {
    return { args, shell: false };
  }
  return { args: args.map(quoteWindowsShellArg), shell: true };
}

export function defaultRunCommand(command, args, options = {}) {
  const invocation = resolveSpawnInvocation(
    command,
    args,
    options.platform ?? process.platform,
  );
  const result = spawnSync(command, invocation.args, {
    stdio: options.capture ? 'pipe' : 'inherit',
    encoding: options.capture ? 'utf8' : undefined,
    shell: invocation.shell,
    cwd: options.cwd,
    env: options.env ?? process.env,
  });
  if (result.error) {
    throw new Error(
      `Failed to run "${command} ${args.join(' ')}": ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = options.capture
      ? `\n${`${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()}`
      : '';
    throw new Error(
      `Command "${command} ${args.join(' ')}" exited with status ${result.status ?? 1}.${detail}`,
    );
  }
  return result;
}

export function verifyJavaToolchain({
  env = process.env,
  platform = process.platform,
  runCommand = defaultRunCommand,
  resolveJava = resolveJavaExecutable,
} = {}) {
  const javaExe = resolveJava(env, platform);
  if (!javaExe) {
    throw new Error(
      'Java 21 is required to build Managed Agent server. ' +
        'Set JAVA_HOME to JDK 21 or add it to PATH, or re-run with --no-java.',
    );
  }
  let javaResult;
  try {
    javaResult = runCommand(
      javaExe,
      ['-XshowSettings:properties', '-version'],
      {
        capture: true,
        env,
      },
    );
  } catch (error) {
    throw new Error(
      `Could not verify Java 21 at ${javaExe} (${error instanceof Error ? error.message : String(error)}). ` +
        'Re-run with --no-java to build TypeScript artifacts only.',
    );
  }
  const major = parseJavaMajorVersion(
    `${javaResult.stdout ?? ''}\n${javaResult.stderr ?? ''}`,
  );
  if (major !== 21) {
    throw new Error(
      `Managed Agent server requires Java 21, but found Java ${major ?? 'unknown'} at ${javaExe}. ` +
        'Set JAVA_HOME to JDK 21 or re-run with --no-java.',
    );
  }

  let mvnResult;
  try {
    mvnResult = runCommand('mvn', ['-v'], { capture: true, env });
  } catch (error) {
    throw new Error(
      `Maven 3.8.9+ is required to build Managed Agent server (${error instanceof Error ? error.message : String(error)}). ` +
        'Install Maven 3.8.9+ or re-run with --no-java.',
    );
  }
  const mvnOutput = `${mvnResult.stdout ?? ''}\n${mvnResult.stderr ?? ''}`;
  const mvnVersion = parseMavenVersion(mvnOutput);
  if (!isMavenVersionSupported(mvnVersion)) {
    throw new Error(
      `Managed Agent server requires Maven 3.8.9+, but found ${mvnVersion?.raw ?? 'unknown'}. ` +
        'Upgrade Maven or re-run with --no-java.',
    );
  }
  const mvnJavaMajor = parseMavenJavaMajorVersion(mvnOutput);
  if (mvnJavaMajor !== undefined && mvnJavaMajor !== 21) {
    throw new Error(
      `Maven is using Java ${mvnJavaMajor}, but Managed Agent server requires Java 21. ` +
        'Set JAVA_HOME to your JDK 21 installation or re-run with --no-java.',
    );
  }
  return { javaExe, mavenVersion: mvnVersion.raw };
}

export function syncManagedAgentApi({
  root,
  stamps,
  force = false,
  env = process.env,
  runCommand = defaultRunCommand,
  globalInputsDigest = computeGlobalBuildDigest(root),
  log = console.log,
}) {
  const specPath = path.join(root, OPENAPI_SPEC_RELATIVE_PATH);
  if (!existsSync(specPath)) return false;

  const { digest: inputsDigest } = computeInputsDigest(root, [
    OPENAPI_SPEC_RELATIVE_PATH,
    OPENAPI_GENERATOR_RELATIVE_PATH,
  ]);
  const digest = combineDigests([inputsDigest, globalInputsDigest]);
  const generatedPath = path.join(root, GENERATED_API_RELATIVE_PATH);
  const currentOutputSig = existsSync(generatedPath)
    ? computeOutputsStatSignature(root, [GENERATED_API_RELATIVE_PATH])
    : undefined;
  if (
    !force &&
    currentOutputSig !== undefined &&
    stamps.openapiSpec?.digest === digest &&
    stamps.openapiSpec?.outputSignature === currentOutputSig
  ) {
    log('[managed-build] OpenAPI client is up to date; skipped regeneration.');
    return false;
  }

  delete stamps.openapiSpec;
  log('[managed-build] Syncing Web Shell Managed Agent OpenAPI client...');
  runCommand(
    'npm',
    ['run', 'generate:managed-agent-api', '--workspace=packages/web-shell'],
    { cwd: root, env },
  );
  if (!existsSync(generatedPath)) {
    throw new Error(
      `OpenAPI client generation did not create ${GENERATED_API_RELATIVE_PATH}.`,
    );
  }
  stamps.openapiSpec = {
    digest,
    outputSignature: computeOutputsStatSignature(root, [
      GENERATED_API_RELATIVE_PATH,
    ]),
  };
  return true;
}

function combineDigests(parts) {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(String(part ?? ''));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function buildCachedStep({
  key,
  label,
  root,
  stamps,
  force,
  computeDigest,
  upstreamDigests = [],
  globalInputsDigest = '',
  requiredOutputs,
  outputRoots = requiredOutputs,
  build,
  log,
}) {
  const own = computeDigest();
  const digest = combineDigests([
    own.digest,
    globalInputsDigest,
    ...upstreamDigests,
  ]);
  const previousStamp = stamps[key];
  const outputsExist = allOutputsExist(root, requiredOutputs);
  const currentOutputSig = outputsExist
    ? computeOutputsStatSignature(root, outputRoots)
    : undefined;
  if (
    !force &&
    outputsExist &&
    previousStamp?.digest === digest &&
    previousStamp?.outputSignature === currentOutputSig
  ) {
    log(`[managed-build] ${label} unchanged; skipped.`);
    return false;
  }
  const forceClean = Boolean(
    force ||
      !previousStamp ||
      !outputsExist ||
      previousStamp.outputSignature !== currentOutputSig,
  );
  // Invalidate this stage's stamp before building so a failed or interrupted
  // run that already emitted partial outputs cannot be skipped after a revert.
  delete stamps[key];
  log(`[managed-build] Building ${label}...`);
  build(forceClean);
  const missing = requiredOutputs.filter(
    (rel) => !existsSync(path.resolve(root, rel)),
  );
  if (missing.length > 0) {
    throw new Error(
      `${label} completed but expected outputs are missing: ${missing.join(', ')}`,
    );
  }
  stamps[key] = {
    digest,
    outputSignature: computeOutputsStatSignature(root, outputRoots),
  };
  return true;
}

function runPnpmBuild(root, workspaces, runCommand, baseEnv, extraEnv) {
  const args = ['pnpm', '-r'];
  for (const workspace of workspaces) {
    args.push('--filter', workspace);
  }
  args.push('run', 'build');
  const env = { ...baseEnv, ...extraEnv };
  if (extraEnv?.QWEN_INCREMENTAL_BUILD === '1') {
    env.QWEN_INCREMENTAL_BUILD = '1';
  } else {
    delete env.QWEN_INCREMENTAL_BUILD;
  }
  runCommand('corepack', args, { cwd: root, env });
}

function computeFileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function safeWriteBuildStamps(stampPath, stamps, log) {
  try {
    writeBuildStamps(stampPath, stamps);
  } catch (error) {
    log(
      `[managed-build] Warning: failed to write build stamps (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
}

function buildJavaArtifacts({
  root,
  stamps,
  options,
  env,
  platform,
  runCommand,
  resolveJava,
  globalInputsDigest,
  log,
}) {
  verifyJavaToolchain({ env, platform, runCommand, resolveJava });

  const sdkPomPath = path.join(
    root,
    'packages',
    'sdk-java',
    'qwencode',
    'pom.xml',
  );
  const sdkVersion = parseMavenProjectVersion(
    readFileSync(sdkPomPath, 'utf8'),
    'qwencode-sdk',
  );
  const override = env['QWEN_MANAGED_MAVEN_REPO_LOCAL']?.trim();
  const m2Repo = override
    ? path.resolve(root, expandHomePrefix(override))
    : resolveMavenLocalRepository({ env, cwd: root });
  // Pin both invocations so settings the resolver cannot read (global
  // settings, .mvn/maven.config, property expressions) cannot install elsewhere.
  const repoArgs = [`-Dmaven.repo.local=${m2Repo}`];
  const sdkInstalledJar = path.join(
    m2Repo,
    'com',
    'alibaba',
    'qwencode-sdk',
    sdkVersion,
    `qwencode-sdk-${sdkVersion}.jar`,
  );
  const sdkDigest = combineDigests([
    computeInputsDigest(root, ['packages/sdk-java/qwencode'], {
      excludeFileRe: JAVA_TEST_DIR_RE,
    }).digest,
    globalInputsDigest,
  ]);

  const sdkJarExists = existsSync(sdkInstalledJar);
  const sdkJarSha256 = sdkJarExists
    ? computeFileSha256(sdkInstalledJar)
    : undefined;

  const shouldInstallSdk =
    options.force ||
    options.verifyJava ||
    !sdkJarExists ||
    stamps.sdkJava?.digest !== sdkDigest ||
    stamps.sdkJava?.repoDir !== m2Repo ||
    stamps.sdkJava?.jarSha256 !== sdkJarSha256;

  if (shouldInstallSdk) {
    delete stamps.sdkJava;
    log(
      '[managed-build] Installing packages/sdk-java/qwencode into local Maven repo...',
    );
    const sdkArgs = [
      '--batch-mode',
      '--no-transfer-progress',
      '-f',
      path.join('packages', 'sdk-java', 'qwencode', 'pom.xml'),
      ...repoArgs,
      '-Dgpg.skip=true',
      '-Dmaven.javadoc.skip=true',
    ];
    if (!options.verifyJava) {
      sdkArgs.push('-DskipTests', '-Dcheckstyle.skip=true');
    }
    sdkArgs.push('clean', 'install');
    runCommand('mvn', sdkArgs, { cwd: root, env });
    if (!existsSync(sdkInstalledJar)) {
      throw new Error(
        `Expected installed SDK JAR at ${sdkInstalledJar} after Maven install.`,
      );
    }
    stamps.sdkJava = {
      digest: sdkDigest,
      repoDir: m2Repo,
      version: sdkVersion,
      jarSha256: computeFileSha256(sdkInstalledJar),
    };
  } else {
    log(
      '[managed-build] packages/sdk-java/qwencode unchanged; skipped Maven install.',
    );
  }

  const serverParentPomPath = path.join(
    root,
    'packages',
    'managed-agent-server',
    'pom.xml',
  );
  const serverVersion = parseMavenProjectVersion(
    readFileSync(serverParentPomPath, 'utf8'),
    'qwen-managed-agent-parent',
  );
  const hasServerLocal = existsSync(
    path.join(
      root,
      'packages',
      'managed-agent-server',
      'server-local',
      'pom.xml',
    ),
  );
  const serverJarRel = path.join(
    'packages',
    'managed-agent-server',
    'server',
    'target',
    `qwen-managed-agent-server-${serverVersion}-exec.jar`,
  );
  const serverLocalJarRel = path.join(
    'packages',
    'managed-agent-server',
    'server-local',
    'target',
    `qwen-managed-agent-server-local-${serverVersion}-exec.jar`,
  );
  const expectedJars = hasServerLocal
    ? [serverJarRel, serverLocalJarRel]
    : [serverJarRel];
  const javaDigest = combineDigests([
    computeManagedJavaSourceDigest(root).digest,
    globalInputsDigest,
  ]);
  const jarsExist = allOutputsExist(root, expectedJars);
  const currentJarSig = jarsExist
    ? computeOutputsStatSignature(root, expectedJars)
    : undefined;

  const shouldBuildServer =
    options.force ||
    options.verifyJava ||
    shouldInstallSdk ||
    !jarsExist ||
    stamps.managedAgentServer?.digest !== javaDigest ||
    stamps.managedAgentServer?.hasServerLocal !== hasServerLocal ||
    stamps.managedAgentServer?.outputSignature !== currentJarSig;

  if (shouldBuildServer) {
    delete stamps.managedAgentServer;
    const projectList = hasServerLocal ? 'server,server-local' : 'server';
    log(
      options.verifyJava
        ? `[managed-build] Running Maven verify for ${projectList} and dependencies (excludes the verification test module)...`
        : `[managed-build] Packaging packages/managed-agent-server executable JARs (-pl ${projectList} -am)...`,
    );
    const serverArgs = [
      '--batch-mode',
      '--no-transfer-progress',
      '-f',
      path.join('packages', 'managed-agent-server', 'pom.xml'),
      ...repoArgs,
      '-pl',
      projectList,
      '-am',
    ];
    if (options.verifyJava) {
      serverArgs.push('clean', 'verify');
    } else {
      serverArgs.push(
        '-DskipTests',
        '-Dcheckstyle.skip=true',
        '-Dspotbugs.skip=true',
        'clean',
        'package',
      );
    }
    runCommand('mvn', serverArgs, {
      cwd: root,
      env: scrubManagedMavenEnv(env),
    });
    const missingJars = expectedJars.filter(
      (rel) => !existsSync(path.join(root, rel)),
    );
    if (missingJars.length > 0) {
      throw new Error(
        `Expected packaged server JAR(s) not found after Maven build: ${missingJars.join(', ')}`,
      );
    }
    // Spring Boot reproducible builds clamp packaged JAR mtimes to 1980-02-01;
    // refresh them so mtime-based callers (e.g. dev:managed-local) recognize
    // the freshly built JARs as up to date.
    const now = new Date();
    for (const rel of expectedJars) {
      utimesSync(path.join(root, rel), now, now);
    }
    stamps.managedAgentServer = {
      digest: javaDigest,
      version: serverVersion,
      hasServerLocal,
      outputSignature: computeOutputsStatSignature(root, expectedJars),
    };
  } else {
    log(
      '[managed-build] packages/managed-agent-server unchanged; skipped Maven package.',
    );
  }
}

function ensureBrowserUse({
  root,
  stamps,
  force,
  globalInputsDigest,
  runCommand,
  env,
  log,
}) {
  return buildCachedStep({
    key: 'browserUse',
    label: '@qwen-code/browser-use',
    root,
    stamps,
    force,
    globalInputsDigest,
    computeDigest: () =>
      computeInputsDigest(root, ['packages/browser-use'], {
        excludeFileRe: TEST_FILE_RE,
      }),
    requiredOutputs: ['packages/browser-use/dist/index.js'],
    outputRoots: ['packages/browser-use/dist'],
    build: () =>
      runPnpmBuild(root, ['@qwen-code/browser-use'], runCommand, env),
    log,
  });
}

function ensureCore({
  root,
  stamps,
  force,
  globalInputsDigest,
  runCommand,
  env,
  log,
}) {
  return buildCachedStep({
    key: 'core',
    label: '@qwen-code/qwen-code-core',
    root,
    stamps,
    force,
    globalInputsDigest,
    computeDigest: () =>
      computeInputsDigest(
        root,
        [
          'packages/core',
          'packages/network-policy/dist',
          'packages/acp-protocol/dist',
          'packages/browser-use/dist',
        ],
        {
          excludeFileRe: TEST_FILE_RE,
        },
      ),
    requiredOutputs: [
      'packages/core/dist/index.js',
      'packages/core/dist/index.d.ts',
      'packages/core/dist/.last_build',
    ],
    outputRoots: ['packages/core/dist'],
    build: (forceClean) =>
      runPnpmBuild(
        root,
        ['@qwen-code/qwen-code-core'],
        runCommand,
        env,
        forceClean ? undefined : { QWEN_INCREMENTAL_BUILD: '1' },
      ),
    log,
  });
}

function ensureSettings({
  root,
  stamps,
  force,
  globalInputsDigest,
  runCommand,
  env,
  log,
}) {
  return buildCachedStep({
    key: 'settings',
    label: '@qwen-code/settings',
    root,
    stamps,
    force,
    globalInputsDigest,
    computeDigest: () =>
      computeInputsDigest(root, ['packages/settings'], {
        excludeFileRe: TEST_FILE_RE,
      }),
    upstreamDigests: [stamps.core?.digest],
    requiredOutputs: ['packages/settings/dist/.last_build'],
    outputRoots: ['packages/settings/dist'],
    build: (forceClean) =>
      runPnpmBuild(
        root,
        ['@qwen-code/settings'],
        runCommand,
        env,
        forceClean ? undefined : { QWEN_INCREMENTAL_BUILD: '1' },
      ),
    log,
  });
}

function ensureAcpBridge({
  root,
  stamps,
  force,
  globalInputsDigest,
  runCommand,
  env,
  log,
}) {
  return buildCachedStep({
    key: 'acpBridge',
    label: '@qwen-code/acp-bridge',
    root,
    stamps,
    force,
    globalInputsDigest,
    computeDigest: () =>
      computeInputsDigest(
        root,
        ['packages/acp-bridge', 'packages/acp-protocol/dist'],
        {
          excludeFileRe: TEST_FILE_RE,
        },
      ),
    upstreamDigests: [stamps.core?.digest],
    requiredOutputs: [
      'packages/acp-bridge/dist/index.js',
      'packages/acp-bridge/dist/index.d.ts',
      'packages/acp-bridge/dist/.last_build',
    ],
    outputRoots: ['packages/acp-bridge/dist'],
    build: (forceClean) =>
      runPnpmBuild(
        root,
        ['@qwen-code/acp-bridge'],
        runCommand,
        env,
        forceClean ? undefined : { QWEN_INCREMENTAL_BUILD: '1' },
      ),
    log,
  });
}

function ensureSdkProtocol({
  root,
  stamps,
  force,
  globalInputsDigest,
  runCommand,
  env,
  log,
}) {
  return buildCachedStep({
    key: 'sdkProtocol',
    label: '@qwen-code/sdk-protocol',
    root,
    stamps,
    force,
    globalInputsDigest,
    computeDigest: () =>
      computeInputsDigest(
        root,
        [
          'packages/sdk-protocol',
          'packages/acp-bridge/dist',
          'packages/sdk-typescript/src/daemon/types.ts',
          ...resolveCoreDistImports(root, 'packages/sdk-protocol/src'),
        ],
        {
          excludeFileRe: TEST_FILE_RE,
        },
      ),
    requiredOutputs: [
      'packages/sdk-protocol/dist/sdk-protocol/src/index.js',
      'packages/sdk-protocol/dist/sdk-protocol/src/index.d.ts',
    ],
    outputRoots: ['packages/sdk-protocol/dist'],
    build: () =>
      runPnpmBuild(root, ['@qwen-code/sdk-protocol'], runCommand, env),
    log,
  });
}

function ensureSdkTypescript({
  root,
  stamps,
  force,
  globalInputsDigest,
  runCommand,
  env,
  log,
}) {
  return buildCachedStep({
    key: 'sdkTypescript',
    label: '@qwen-code/sdk',
    root,
    stamps,
    force,
    globalInputsDigest,
    // sdk-protocol preserves core imports that the SDK and Web Shell inline.
    upstreamDigests: [stamps.sdkProtocol.digest],
    computeDigest: () =>
      computeInputsDigest(
        root,
        [
          'packages/sdk-typescript',
          'packages/sdk-protocol/dist',
          'packages/acp-bridge/dist',
          'packages/acp-protocol/dist',
          'packages/network-policy/dist',
          'packages/browser-use/dist',
          'LICENSE',
          ...resolveCoreDistImports(root, 'packages/sdk-typescript/src'),
        ],
        {
          excludePaths: ['packages/sdk-typescript/test'],
          excludeFileRe: TEST_FILE_RE,
        },
      ),
    requiredOutputs: [
      'packages/sdk-typescript/dist/index.mjs',
      'packages/sdk-typescript/dist/daemon/index.js',
      'packages/sdk-typescript/dist/daemon/transcript.js',
    ],
    outputRoots: ['packages/sdk-typescript/dist'],
    build: () => runPnpmBuild(root, ['@qwen-code/sdk'], runCommand, env),
    log,
  });
}

const MANAGED_HOST_BUNDLE_RELATIVE_PATH = path.join(
  'packages',
  'web-shell',
  'dist-managed-host',
  'index.js',
);

function buildManagedHostEntry({ root, env, runCommand, log }) {
  log('[managed-build] Building @qwen-code/web-shell managed-host entry...');
  runCommand(
    'npm',
    ['run', 'build:managed-host', '--workspace=@qwen-code/web-shell'],
    { cwd: root, env: withHeapLimit(env, 4096) },
  );
  if (!existsSync(path.join(root, MANAGED_HOST_BUNDLE_RELATIVE_PATH))) {
    throw new Error(
      `npm run build:managed-host completed without producing ${MANAGED_HOST_BUNDLE_RELATIVE_PATH}.`,
    );
  }
}

export function runManagedBuild(
  argv,
  {
    root = DEFAULT_ROOT,
    env = process.env,
    platform = process.platform,
    runCommand = defaultRunCommand,
    resolveJava = resolveJavaExecutable,
    log = console.log,
  } = {},
) {
  const options = parseManagedBuildArgs(argv);
  if (!options) return false;

  const stampPath = path.join(root, MANAGED_BUILD_STAMP_RELATIVE_PATH);
  const rawStamps = readBuildStamps(stampPath);
  const stamps =
    rawStamps.version === MANAGED_BUILD_STAMPS_VERSION
      ? rawStamps
      : { version: MANAGED_BUILD_STAMPS_VERSION };
  const globalInputsDigest = computeGlobalBuildDigest(root);
  const startedAt = Date.now();

  try {
    // Keep OpenAPI client in sync before any Web Shell or Managed Host build.
    syncManagedAgentApi({
      root,
      stamps,
      force: options.force,
      env,
      runCommand,
      globalInputsDigest,
      log,
    });

    runCommand('npm', ['run', 'generate'], { cwd: root, env });

    ensureBrowserUse({
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      runCommand,
      env,
      log,
    });

    if (options.managedHost && !options.managed) {
      log(
        '[managed-build] Building Managed Host dependency chain (core -> acp-bridge -> sdk-protocol -> sdk)...',
      );
      runPnpmBuild(
        root,
        ['@qwen-code/network-policy', '@qwen-code/acp-protocol'],
        runCommand,
        env,
        options.force ? undefined : { QWEN_INCREMENTAL_BUILD: '1' },
      );
      ensureCore({
        root,
        stamps,
        force: options.force,
        globalInputsDigest,
        runCommand,
        env,
        log,
      });
      ensureAcpBridge({
        root,
        stamps,
        force: options.force,
        globalInputsDigest,
        runCommand,
        env,
        log,
      });
      ensureSdkProtocol({
        root,
        stamps,
        force: options.force,
        globalInputsDigest,
        runCommand,
        env,
        log,
      });
      ensureSdkTypescript({
        root,
        stamps,
        force: options.force,
        globalInputsDigest,
        runCommand,
        env,
        log,
      });
      buildManagedHostEntry({ root, env, runCommand, log });
      safeWriteBuildStamps(stampPath, stamps, log);
      log(
        `[managed-build] Done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`,
      );
      return true;
    }

    if (!options.noBundle) {
      buildCachedStep({
        key: 'generatedUi',
        label: '@qwen-code/generated-ui',
        root,
        stamps,
        force: options.force,
        globalInputsDigest,
        computeDigest: () =>
          computeInputsDigest(root, ['integrations/generated-ui']),
        requiredOutputs: [
          'integrations/generated-ui/dist/bundled-main.js',
          'integrations/generated-ui/dist/app.html',
          'integrations/generated-ui/dist/skills/generated-ui/SKILL.md',
          'integrations/generated-ui/dist/THIRD_PARTY_NOTICES.txt',
        ],
        outputRoots: ['integrations/generated-ui/dist'],
        build: () =>
          runPnpmBuild(root, ['@qwen-code/generated-ui'], runCommand, env),
        log,
      });
    }

    log(
      '[managed-build] Building fast incremental TypeScript workspaces (protocols, channels, worker-gateway)...',
    );
    runPnpmBuild(
      root,
      MANAGED_FAST_TS_WORKSPACES,
      runCommand,
      env,
      options.force ? undefined : { QWEN_INCREMENTAL_BUILD: '1' },
    );

    ensureCore({
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      runCommand,
      env,
      log,
    });

    ensureSettings({
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      runCommand,
      env,
      log,
    });

    ensureAcpBridge({
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      runCommand,
      env,
      log,
    });

    ensureSdkProtocol({
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      runCommand,
      env,
      log,
    });

    ensureSdkTypescript({
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      runCommand,
      env,
      log,
    });

    const webTemplateOutputs = [
      'packages/web-templates/dist/index.js',
      'packages/web-templates/dist/index.d.ts',
      'packages/web-templates/src/generated/insightTemplate.ts',
      'packages/web-templates/src/generated/exportTranscriptDocumentTemplate.ts',
    ];
    const webTemplateOutputRoots = [
      'packages/web-templates/dist',
      'packages/web-templates/src/generated',
    ];
    const transcriptPath = path.join(
      root,
      'packages',
      'web-shell',
      'dist',
      'transcript.js',
    );

    if (options.noWeb) {
      if (options.force || !existsSync(transcriptPath)) {
        log(
          '[managed-build] Building minimal @qwen-code/web-shell transcript entry for web-templates...',
        );
        runCommand(
          'corepack',
          [
            'pnpm',
            '--filter',
            '@qwen-code/web-shell',
            'exec',
            'vite',
            'build',
            '--config',
            'vite.lib.config.ts',
            '--mode',
            'transcript',
          ],
          {
            cwd: root,
            env: withHeapLimit(env, 4096),
          },
        );
        if (!existsSync(transcriptPath)) {
          throw new Error(
            'Minimal @qwen-code/web-shell transcript build did not produce packages/web-shell/dist/transcript.js.',
          );
        }
      } else {
        log(
          '[managed-build] Skipping @qwen-code/web-shell (--no-web; reusing existing dist/transcript.js).',
        );
      }
    } else {
      buildCachedStep({
        key: 'webShell',
        label: '@qwen-code/web-shell',
        root,
        stamps,
        force: options.force,
        globalInputsDigest,
        upstreamDigests: [stamps.sdkProtocol.digest],
        computeDigest: () =>
          computeInputsDigest(
            root,
            [
              'packages/web-shell',
              'packages/channels',
              'packages/sdk-typescript/dist',
              'packages/sdk-protocol/dist',
              'packages/acp-bridge/dist',
              'packages/acp-protocol/dist',
              'packages/network-policy/dist',
              ...resolveCoreDistImports(root, 'packages/web-shell/client'),
            ],
            {
              excludePaths: [
                'packages/web-shell/NOTICES.txt',
                'packages/web-shell/client/e2e',
              ],
              excludeFileRe: TEST_FILE_RE,
            },
          ),
        requiredOutputs: [
          'packages/web-shell/dist/index.html',
          'packages/web-shell/dist/assets',
          'packages/web-shell/dist/transcript.js',
          'packages/web-shell/dist/index.js',
        ],
        outputRoots: ['packages/web-shell/dist'],
        build: () =>
          runPnpmBuild(root, ['@qwen-code/web-shell'], runCommand, env, {
            QWEN_SKIP_NOTICE_GENERATION: '1',
          }),
        log,
      });
    }

    buildCachedStep({
      key: 'webTemplates',
      label: '@qwen-code/web-templates',
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      computeDigest: () =>
        computeInputsDigest(
          root,
          ['packages/web-templates', 'packages/web-shell/dist/transcript.js'],
          {
            excludePaths: ['packages/web-templates/src/generated'],
            excludeFileRe: TEST_FILE_RE,
          },
        ),
      requiredOutputs: webTemplateOutputs,
      outputRoots: webTemplateOutputRoots,
      build: () =>
        runPnpmBuild(root, ['@qwen-code/web-templates'], runCommand, env),
      log,
    });
    const activeTemplatesDigest = stamps.webTemplates?.digest;

    buildCachedStep({
      key: 'serve',
      label: '@qwen-code/serve',
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      computeDigest: () =>
        computeInputsDigest(root, ['packages/serve', 'packages/channels'], {
          excludePaths: ['packages/serve/src/__fixtures__'],
          excludeFileRe: TEST_FILE_RE,
        }),
      upstreamDigests: [
        stamps.core?.digest,
        stamps.settings?.digest,
        stamps.acpBridge?.digest,
        stamps.sdkProtocol?.digest,
        stamps.sdkTypescript?.digest,
        activeTemplatesDigest,
      ],
      requiredOutputs: ['packages/serve/dist/.last_build'],
      outputRoots: ['packages/serve/dist'],
      build: (forceClean) =>
        runPnpmBuild(
          root,
          ['@qwen-code/serve'],
          runCommand,
          env,
          forceClean ? undefined : { QWEN_INCREMENTAL_BUILD: '1' },
        ),
      log,
    });

    buildCachedStep({
      key: 'cli',
      label: '@qwen-code/qwen-code (packages/cli)',
      root,
      stamps,
      force: options.force,
      globalInputsDigest,
      computeDigest: () =>
        computeInputsDigest(
          root,
          ['packages/cli', 'packages/channels', 'packages/audio-capture/dist'],
          {
            excludeFileRe: TEST_FILE_RE,
          },
        ),
      upstreamDigests: [
        stamps.core?.digest,
        stamps.settings?.digest,
        stamps.acpBridge?.digest,
        stamps.sdkProtocol?.digest,
        stamps.sdkTypescript?.digest,
        stamps.serve?.digest,
        activeTemplatesDigest,
      ],
      requiredOutputs: [
        'packages/cli/dist/index.js',
        'packages/cli/dist/.last_build',
      ],
      outputRoots: ['packages/cli/dist'],
      build: (forceClean) =>
        runPnpmBuild(
          root,
          ['{./packages/cli}'],
          runCommand,
          env,
          forceClean ? undefined : { QWEN_INCREMENTAL_BUILD: '1' },
        ),
      log,
    });

    if (options.managedHost) {
      buildManagedHostEntry({ root, env, runCommand, log });
    }

    if (!options.noBundle) {
      const cliBundlePath = path.join(root, 'dist', 'cli.js');
      const webShellBundlePath = path.join(
        root,
        'dist',
        'web-shell',
        'index.html',
      );
      const bundleExtraDigest = computeInputsDigest(
        root,
        [
          'esbuild.config.js',
          'scripts/esbuild-shims.js',
          'scripts/copy_bundle_assets.js',
          'integrations/external-context/src',
          'packages/worker-gateway/src',
          'packages/channels',
          'docs/users',
        ],
        { excludeFileRe: TEST_FILE_RE },
      ).digest;
      const webShellDistDir = path.join(root, 'packages', 'web-shell', 'dist');
      const webShellPayloadDigest = existsSync(webShellDistDir)
        ? computeInputsDigest(root, ['packages/web-shell/dist'], {
            excludeFileRe: TEST_FILE_RE,
          }).digest
        : '';
      const bundleCompositeDigest = combineDigests([
        globalInputsDigest,
        bundleExtraDigest,
        stamps.core?.digest,
        stamps.settings?.digest,
        stamps.acpBridge?.digest,
        stamps.sdkProtocol?.digest,
        stamps.sdkTypescript?.digest,
        stamps.generatedUi?.digest,
        stamps.serve?.digest,
        stamps.cli?.digest,
        activeTemplatesDigest,
        options.noWeb ? '' : stamps.webShell?.digest,
        webShellPayloadDigest,
      ]);
      const currentBundleStat = existsSync(cliBundlePath)
        ? statSync(cliBundlePath)
        : undefined;
      const currentBundleOutputSig = currentBundleStat
        ? computeOutputsStatSignature(root, ['dist'])
        : undefined;
      const needsBundle =
        options.force ||
        !currentBundleStat ||
        (!options.noWeb && !existsSync(webShellBundlePath)) ||
        stamps.managedBundle?.compositeDigest !== bundleCompositeDigest ||
        stamps.managedBundle?.outputSignature !== currentBundleOutputSig;

      if (needsBundle) {
        delete stamps.managedBundle;
        log('[managed-build] Bundling dist/cli.js...');
        runCommand('npm', ['run', 'bundle'], {
          cwd: root,
          env: withHeapLimit(env, 4096),
        });
        if (!existsSync(cliBundlePath)) {
          throw new Error(
            'npm run bundle completed without producing dist/cli.js.',
          );
        }
        const bundleStat = statSync(cliBundlePath);
        stamps.managedBundle = {
          compositeDigest: bundleCompositeDigest,
          noWeb: options.noWeb,
          outputSignature: computeOutputsStatSignature(root, ['dist']),
          cliJsMtimeMs: bundleStat.mtimeMs,
          cliJsSize: bundleStat.size,
          builtAt: new Date().toISOString(),
        };
      } else {
        log('[managed-build] dist/cli.js bundle unchanged; skipped.');
      }
    }

    if (!options.noJava) {
      buildJavaArtifacts({
        root,
        stamps,
        options,
        env,
        platform,
        runCommand,
        resolveJava,
        globalInputsDigest,
        log,
      });
    }

    safeWriteBuildStamps(stampPath, stamps, log);
    log(
      `[managed-build] Done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`,
    );
    return true;
  } catch (error) {
    // Persist stamps for stages that already succeeded so retries skip them.
    try {
      writeBuildStamps(stampPath, stamps);
    } catch {
      // Ignore cache write errors while surfacing the primary build failure.
    }
    throw error;
  }
}
