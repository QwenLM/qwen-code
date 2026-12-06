/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prepares the bundled CLI package for npm publishing
 * This script adds publishing metadata (package.json, README, LICENSE) to dist/
 * All runtime assets (cli.js, vendor/, *.sb) are already in dist/ from the bundle step
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import os from 'node:os';
import {
  NPM_BUN_OPTIONAL_DEPENDENCIES,
  NPM_OPENTUI_NATIVE_ASSETS,
  prepareNpmOpenTuiAssets,
  stageOpenTuiPackages,
} from './opentui-package-assets.js';
import {
  NATIVE_PLATFORM_PACKAGES,
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from './release-packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');
const TEST_FILE_RE = /\.(test|spec)\.(d\.)?[mc]?[jt]s(\.map)?$/;
// The docker-sandbox E2E leg builds its image by running this script, so an
// over-budget package turns main's E2E run red as well as blocking publishing.
const DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES = 160 * 1024 * 1024;
const PACKAGE_TEXT_FILE_RE =
  /\.(?:[cm]?[jt]sx?|json|md|html|css|txt|ya?ml|sh|svg|map)$/i;
const PACKAGE_SCAN_FORBIDDEN_LITERALS = [
  ['chrome', 'devtools', 'mcp'].join('-'),
  ['puppeteer', 'core'].join('-'),
  ['oastify', 'com'].join('.'),
  ['webhook', 'site'].join('.'),
  ['ngrok', 'io'].join('.'),
  ['ngrok-free', 'app'].join('.'),
];
const NATIVE_LOCK_TIMEOUT_MS = 30_000;
const NATIVE_LOCK_STALE_MS = 60_000;
const NATIVE_LOCK_TMP_PRUNE_AGE_MS = 5 * 60_000;
const NATIVE_LOCK_POLL_MS = 25;

export function preparePackage({
  rootDir = defaultRootDir,
  requireNativeAudioCapture = process.env
    .QWEN_REQUIRE_AUDIO_CAPTURE_PREBUILD === '1',
  maxPackageUnpackedBytes = DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES,
  opentuiModulesDir,
  npmDistribution = true,
} = {}) {
  const distDir = path.join(rootDir, 'dist');

  verifyBundleArtifacts(rootDir, distDir);
  if (npmDistribution) {
    prepareNpmOpenTuiAssets(distDir, opentuiModulesDir);
    stageNativePlatformPackages(rootDir, distDir);
  }
  copyDocumentationFiles(rootDir, distDir);
  copyLocales(rootDir, distDir);
  copyExtensionExamples(rootDir, distDir);
  verifyNativeAudioCapturePackage(rootDir, distDir, {
    required: requireNativeAudioCapture,
  });
  writeDistPackageJson(rootDir, distDir, npmDistribution);
  assertNoSensitivePackageScanLiterals(distDir);
  assertPreparedPackageSize(distDir, maxPackageUnpackedBytes);
  printPackageStructure(distDir);
}

if (isDirectRun()) {
  if (process.argv.includes('--host-runtime')) {
    preparePackage({ npmDistribution: false });
  } else {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-npm-opentui-'));
    try {
      const opentuiModulesDir = stageOpenTuiPackages(
        defaultRootDir,
        staging,
        Object.keys(NPM_OPENTUI_NATIVE_ASSETS),
      );
      preparePackage({ opentuiModulesDir });
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
}

function isDirectRun() {
  return process.argv[1]
    ? fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
    : false;
}

function verifyBundleArtifacts(rootDir, distDir) {
  const requiredPaths = [
    path.join(distDir, 'cli.js'),
    path.join(distDir, 'execution-worker.js'),
    path.join(distDir, 'mem0', 'main.js'),
    path.join(distDir, 'mem0', 'write-confirmation.js'),
    path.join(distDir, 'generated-ui', 'main.js'),
    path.join(distDir, 'generated-ui', 'app.html'),
    path.join(distDir, 'generated-ui', 'skills', 'generated-ui', 'SKILL.md'),
    path.join(distDir, 'generated-ui', 'THIRD_PARTY_NOTICES.txt'),
    path.join(distDir, 'sandboxBwrapRelay.js'),
    path.join(distDir, 'sandboxLandlockRelay.js'),
    path.join(distDir, 'sandboxFileWorker.js'),
    path.join(distDir, 'vendor'),
    path.join(distDir, 'bundled', 'qc-helper', 'docs'),
    // The Web Shell ships with the published package ("Web Shell out of the
    // box"). Gate on it here so a build that skipped the web-shell workspace
    // (e.g. `npm ci --ignore-scripts` bypassing the root `prepare`) fails
    // loudly during packaging instead of silently publishing an API-only CLI
    // whose `GET /` 404s. copy_bundle_assets.js stays warn-and-skip for
    // --cli-only dev bundles; this is the release gate.
    path.join(distDir, 'web-shell', 'index.html'),
    path.join(distDir, 'web-shell', 'assets'),
    path.join(distDir, 'web-shell', 'manifest.webmanifest'),
    path.join(distDir, 'web-shell', 'sw.js'),
    path.join(distDir, 'export-transcript-document.js'),
    path.join(distDir, 'export-transcript-document.css'),
  ];

  if (!fs.existsSync(distDir)) {
    console.error('Error: dist/ directory not found');
    console.error('Please run "npm run bundle" first');
    process.exit(1);
  }

  for (const requiredPath of requiredPaths) {
    if (!fs.existsSync(requiredPath)) {
      console.error(
        `Error: Required package artifact not found: ${requiredPath}`,
      );
      console.error('Please run "npm run bundle" first');
      process.exit(1);
    }
  }
}

function copyDocumentationFiles(rootDir, distDir) {
  console.log('Copying documentation files...');
  const filesToCopy = ['README.md', 'LICENSE'];
  for (const file of filesToCopy) {
    const sourcePath = path.join(rootDir, file);
    const destPath = path.join(distDir, file);
    if (fs.existsSync(sourcePath)) {
      fs.copyFileSync(sourcePath, destPath);
      console.log(`Copied ${file}`);
    } else {
      console.warn(`Warning: ${file} not found at ${sourcePath}`);
    }
  }
}

function copyLocales(rootDir, distDir) {
  console.log('Copying locales folder...');
  const localesSourceDir = path.join(
    rootDir,
    'packages',
    'cli',
    'src',
    'i18n',
    'locales',
  );
  const localesDestDir = path.join(distDir, 'locales');

  if (fs.existsSync(localesSourceDir)) {
    copyRecursiveSync(localesSourceDir, localesDestDir);
    console.log('Copied locales folder');
  } else {
    console.warn(`Warning: locales folder not found at ${localesSourceDir}`);
  }
}

function copyExtensionExamples(rootDir, distDir) {
  console.log('Copying extension examples folder...');
  const extensionExamplesDir = path.join(
    rootDir,
    'packages',
    'cli',
    'src',
    'commands',
    'extensions',
    'examples',
  );
  const extensionExamplesDestDir = path.join(distDir, 'examples');

  if (fs.existsSync(extensionExamplesDir)) {
    copyRecursiveSync(extensionExamplesDir, extensionExamplesDestDir);
    console.log('Copied extension examples folder');
  } else {
    console.warn(
      `Warning: extension examples folder not found at ${extensionExamplesDir}`,
    );
  }
}

function verifyNativeAudioCapturePackage(rootDir, distDir, { required } = {}) {
  console.log('Verifying native audio capture package...');

  const addonSrc = path.join(rootDir, 'packages', 'audio-capture');
  const addonDest = path.join(
    distDir,
    'node_modules',
    '@qwen-code',
    'audio-capture',
  );
  const requiredPaths = [
    path.join(addonSrc, 'dist'),
    path.join(addonSrc, 'prebuilds'),
    path.join(addonSrc, 'package.json'),
  ];

  fs.rmSync(addonDest, { recursive: true, force: true });

  for (const requiredPath of requiredPaths) {
    if (!fs.existsSync(requiredPath)) {
      const message = `audio capture package artifact not found at ${requiredPath}`;
      if (required) {
        throw new Error(
          `Required ${message}. ` +
            'Cannot publish package without native voice capture.',
        );
      }
      console.warn(`Warning: ${message}`);
      return;
    }
  }
  for (const [artifactPath, description, predicate] of [
    [
      path.join(addonSrc, 'dist'),
      'runtime JS',
      (filePath) => /\.[cm]?js$/.test(filePath) && !TEST_FILE_RE.test(filePath),
    ],
    [
      path.join(addonSrc, 'prebuilds'),
      'native prebuild',
      (filePath) => filePath.endsWith('.node'),
    ],
  ]) {
    if (!hasFileMatching(artifactPath, predicate)) {
      const message = `audio capture package artifact has no ${description}: ${artifactPath}`;
      if (required) {
        throw new Error(
          `Required ${message}. ` +
            'Cannot publish package without native voice capture.',
        );
      }
      console.warn(`Warning: ${message}`);
      return;
    }
  }

  let addonPkg;
  try {
    addonPkg = JSON.parse(
      fs.readFileSync(path.join(addonSrc, 'package.json'), 'utf8'),
    );
  } catch {
    const message = `audio capture package.json is not valid JSON at ${path.join(
      addonSrc,
      'package.json',
    )}`;
    if (required) {
      throw new Error(
        `Required ${message}. ` +
          'Cannot publish package without native voice capture.',
      );
    }
    console.warn(`Warning: ${message}`);
    return;
  }
  const addonRequire = createRequire(path.join(addonSrc, 'package.json'));
  for (const dependencyName of Object.keys(addonPkg.dependencies ?? {})) {
    try {
      addonRequire.resolve(`${dependencyName}/package.json`);
    } catch {
      const message = `audio capture dependency not resolvable: ${dependencyName}`;
      if (required) {
        throw new Error(
          `Required ${message}. ` +
            'Cannot publish package without native voice capture.',
        );
      }
      console.warn(`Warning: ${message}`);
      return;
    }
  }

  console.log('Verified native audio capture package');
}

function hasFileMatching(dir, predicate) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    const stat = fs.statSync(entryPath);
    if (stat.isDirectory()) {
      if (hasFileMatching(entryPath, predicate)) return true;
    } else if (stat.isFile() && predicate(entryPath)) {
      return true;
    }
  }
  return false;
}

function writeDistPackageJson(rootDir, distDir, npmDistribution) {
  console.log('Creating package.json for distribution...');

  const cliEntryPath = path.join(distDir, 'cli-entry.js');
  fs.copyFileSync(path.join(__dirname, 'cli-entry.js'), cliEntryPath);
  fs.chmodSync(cliEntryPath, 0o755);
  console.log('Created dist cli-entry.js wrapper');

  const rootPackageJson = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'),
  );
  const coreManifest = JSON.parse(
    fs.readFileSync(
      path.join(rootDir, 'packages', 'core', 'package.json'),
      'utf-8',
    ),
  );
  // Resolve sharp the way core does at runtime — the nearest
  // node_modules/sharp above packages/core — so the published manifest pins
  // the version this release was built against, whichever package manager
  // installed the tree.
  let sharpVersion;
  for (
    let dir = path.join(rootDir, 'packages', 'core');
    ;
    dir = path.dirname(dir)
  ) {
    const manifest = path.join(dir, 'node_modules', 'sharp', 'package.json');
    if (fs.existsSync(manifest)) {
      sharpVersion = JSON.parse(fs.readFileSync(manifest, 'utf-8')).version;
      break;
    }
    if (dir === rootDir || path.dirname(dir) === dir) break;
  }
  const declared = coreManifest.dependencies?.sharp;
  if (!sharpVersion || !declared || !semver.satisfies(sharpVersion, declared)) {
    throw new Error(
      `sharp is not installed at a version packages/core accepts ` +
        `(installed ${sharpVersion ?? 'none'}, ` +
        `packages/core declares ${declared ?? 'none'})`,
    );
  }
  // The six `@lydell/node-pty*` platform pins ship in the tarball's
  // optionalDependencies and decide which bundled ConPTY `conpty.dll` /
  // `OpenConsole.exe` real Windows users get. Derive them from
  // packages/core/package.json — the single source conpty-host.ts verifies its
  // release path against (and its pin tripwire asserts) — instead of a third
  // hardcoded table, so a bump of the native backend in one manifest cannot
  // silently ship an unverified pin here. Mirrors the sharp / audio-capture
  // derivations above.
  const nodePtyPins = Object.fromEntries(
    Object.entries(coreManifest.optionalDependencies ?? {}).filter(([name]) =>
      name.startsWith('@lydell/node-pty'),
    ),
  );

  const distPackageJson = {
    name: rootPackageJson.name,
    version: rootPackageJson.version,
    description:
      rootPackageJson.description || 'Qwen Code - AI-powered coding assistant',
    repository: rootPackageJson.repository,
    type: 'module',
    main: 'cli.js',
    bin: {
      qwen: 'cli-entry.js',
    },
    files: [
      'cli-entry.js',
      'cli.js',
      'execution-worker.js',
      // Worker thread entry loaded by FzfWorkerHandle at runtime via
      // `resolveBundleDir(import.meta.url)` + `path.join(dir, 'fzfWorker.js')`.
      // Must ship in the tarball or the @-picker silently falls back to the
      // in-thread AsyncFzf path on big workspaces in npm-installed CLIs.
      'fzfWorker.js',
      'glob-search-worker.js',
      'codeModeHost.js',
      'mod-worker.js',
      'sandboxBwrapRelay.js',
      'sandboxLandlockRelay.js',
      'sandboxFileWorker.js',
      'mem0',
      'generated-ui',
      'chunks',
      'vendor',
      '*.sb',
      'README.md',
      'LICENSE',
      'locales',
      'examples',
      'bundled',
      'web-shell',
      'export-transcript-document.js',
      'export-transcript-document.css',
      ...(npmDistribution
        ? [
            'opentui-assets/@opentui/core',
            'opentui-assets/web-tree-sitter',
            ...Object.keys(NPM_OPENTUI_NATIVE_ASSETS).map(
              (name) => `opentui-assets/${name}`,
            ),
          ]
        : []),
    ],
    config: rootPackageJson.config,
    dependencies: {},
    optionalDependencies: {
      ...(npmDistribution ? NPM_BUN_OPTIONAL_DEPENDENCIES : {}),
      ...(npmDistribution
        ? Object.fromEntries(
            NATIVE_PLATFORM_PACKAGES.map((name) => [
              name,
              rootPackageJson.version,
            ]),
          )
        : {}),
      '@qwen-code/audio-capture': rootPackageJson.version,
      ...nodePtyPins,
      '@teddyzhu/clipboard': '0.0.5',
      '@teddyzhu/clipboard-darwin-arm64': '0.0.5',
      '@teddyzhu/clipboard-darwin-x64': '0.0.5',
      '@teddyzhu/clipboard-linux-x64-gnu': '0.0.5',
      '@teddyzhu/clipboard-linux-arm64-gnu': '0.0.5',
      '@teddyzhu/clipboard-win32-x64-msvc': '0.0.5',
      '@teddyzhu/clipboard-win32-arm64-msvc': '0.0.5',
      // sharp is a native module externalized in esbuild. Declaring sharp alone
      // is sufficient: its own optionalDependencies pull in the matching @img
      // platform binary for every OS/arch npm installs onto, so the platform
      // packages are not pinned here (pinning them drifts on a sharp bump).
      // The version is exact-pinned like all other native optional deps in this
      // manifest — a project-wide convention that keeps the published tarball
      // reproducible. Sharp's recurring CVE stream means users must wait for a
      // CLI release to pick up libvips fixes; nightly releases keep the
      // turnaround short.
      sharp: sharpVersion,
    },
    engines: rootPackageJson.engines,
  };

  fs.writeFileSync(
    path.join(distDir, 'package.json'),
    JSON.stringify(distPackageJson, null, 2) + '\n',
  );
}

function hasMatchingStagedNativePackage(nativeOutDir, spec, expectedVersion) {
  const manifestPath = path.join(nativeOutDir, spec.id, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    return false;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    return (
      manifest.name === spec.packageName && manifest.version === expectedVersion
    );
  } catch {
    return false;
  }
}

function getNativeVendorCandidates(
  rootDir,
  distDir,
  nativeOutDir,
  spec,
  expectedVersion,
) {
  const coreVendorDir = path.join(rootDir, 'packages', 'core', 'vendor');
  if (fs.existsSync(coreVendorDir)) {
    return [coreVendorDir];
  }
  const candidates = [path.join(distDir, 'vendor')];
  if (hasMatchingStagedNativePackage(nativeOutDir, spec, expectedVersion)) {
    candidates.push(path.join(nativeOutDir, spec.id, 'vendor'));
  }
  return candidates;
}

function resolveNativeBinarySource(
  rootDir,
  distDir,
  nativeOutDir,
  spec,
  tool,
  leaf,
  expectedVersion,
) {
  const candidates = getNativeVendorCandidates(
    rootDir,
    distDir,
    nativeOutDir,
    spec,
    expectedVersion,
  );
  for (const vendorRoot of candidates) {
    const binaryPath = path.join(vendorRoot, tool, spec.vendorDir, leaf);
    if (fs.existsSync(binaryPath)) {
      return { vendorRoot, binaryPath };
    }
  }
  return null;
}

function resolveNativeExtraFileSource(
  rootDir,
  distDir,
  nativeOutDir,
  spec,
  tool,
  extraFile,
  expectedVersion,
) {
  const candidates = getNativeVendorCandidates(
    rootDir,
    distDir,
    nativeOutDir,
    spec,
    expectedVersion,
  );
  for (const vendorRoot of candidates) {
    const extraPath = path.join(vendorRoot, tool, extraFile);
    if (fs.existsSync(extraPath)) {
      return extraPath;
    }
  }
  return null;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function nativeStageLockRoot(rootDir) {
  // Keep the lock directory inside rootDir so every process writing to the
  // same dist-native shares one lock regardless of per-process TMPDIR.
  return path.join(path.resolve(rootDir), '.dist-native-locks');
}

function readProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const closeParen = raw.lastIndexOf(')');
      if (closeParen === -1) return null;
      const fields = raw
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/);
      const state = fields[0];
      if (state === 'Z' || state === 'X') {
        return { alive: false, startTime: null };
      }
      return { alive: true, startTime: fields[19] || null };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { alive: false, startTime: null };
      }
      return null;
    }
  }
  if (process.platform !== 'win32') {
    try {
      const out = execFileSync(
        'ps',
        ['-o', 'stat=,lstart=', '-p', String(pid)],
        {
          encoding: 'utf-8',
          env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
      const match = /^(\S+)\s+(.+)$/.exec(out);
      if (!match) return null;
      if (match[1].startsWith('Z')) {
        return { alive: false, startTime: null };
      }
      return { alive: true, startTime: match[2].trim() };
    } catch {
      return null;
    }
  }
  return null;
}

function formatTicketSeq(seq) {
  return String(seq).padStart(15, '0');
}

function listTickets(lockRoot) {
  const lockSeqs = [];
  const doneSeqs = new Set();
  let maxSeq = 0;
  for (const name of fs.readdirSync(lockRoot)) {
    const match = /^(\d+)\.(lock|done)$/.exec(name);
    if (!match) continue;
    const seq = Number(match[1]);
    if (seq > maxSeq) maxSeq = seq;
    if (match[2] === 'lock') {
      lockSeqs.push(seq);
    } else {
      doneSeqs.add(seq);
    }
  }
  lockSeqs.sort((a, b) => a - b);
  return {
    maxSeq,
    activeSeqs: lockSeqs.filter((seq) => !doneSeqs.has(seq)),
  };
}

function isTicketStale(lockPath) {
  let ageMs = 0;
  try {
    ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      try {
        process.kill(parsed.pid, 0);
      } catch (error) {
        if (error?.code === 'ESRCH') {
          return true;
        }
      }
      const identity = readProcessIdentity(parsed.pid);
      if (identity && !identity.alive) {
        return true;
      }
      if (
        typeof parsed.startTime === 'string' &&
        parsed.startTime.length > 0 &&
        identity?.startTime
      ) {
        // When both ticket and live process expose startTime, identity is
        // authoritative: evict immediately on PID reuse, and never evict the
        // exact live holder even if stopped/slept beyond NATIVE_LOCK_STALE_MS.
        return identity.startTime !== parsed.startTime;
      }
      return ageMs > NATIVE_LOCK_STALE_MS;
    }
  } catch {
    // Fall through to age bound for unreadable/corrupt ticket files.
  }
  return ageMs > NATIVE_LOCK_STALE_MS;
}

function markTicketDone(lockRoot, seq) {
  const donePath = path.join(lockRoot, `${formatTicketSeq(seq)}.done`);
  fs.closeSync(fs.openSync(donePath, 'a'));
}

function pruneStaleTicketTemps(lockRoot) {
  // Never prune numbered .lock/.done files so ticket numbers stay strictly
  // monotonic and no delayed process can ever reuse a retired sequence number.
  // Only clean orphaned .tmp-* staging files left by killed processes.
  try {
    const cutoff = Date.now() - NATIVE_LOCK_TMP_PRUNE_AGE_MS;
    for (const name of fs.readdirSync(lockRoot)) {
      if (!name.startsWith('.tmp-')) continue;
      const tmpPath = path.join(lockRoot, name);
      try {
        if (fs.statSync(tmpPath).mtimeMs < cutoff) {
          fs.rmSync(tmpPath, { force: true });
        }
      } catch {
        // Already removed.
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
}

function claimMonotonicTicket(lockRoot, deadline) {
  const tmpFile = path.join(
    lockRoot,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const startTime = readProcessIdentity(process.pid)?.startTime ?? null;
  fs.writeFileSync(
    tmpFile,
    JSON.stringify({
      pid: process.pid,
      ...(startTime ? { startTime } : {}),
    }) + '\n',
  );
  try {
    while (true) {
      const { maxSeq } = listTickets(lockRoot);
      const candidate = maxSeq + 1;
      const lockPath = path.join(
        lockRoot,
        `${formatTicketSeq(candidate)}.lock`,
      );
      try {
        // Atomic linkSync publishes the complete { pid } ticket at the exact
        // instant the filename appears, with kernel-enforced EEXIST uniqueness.
        fs.linkSync(tmpFile, lockPath);
        return candidate;
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw error;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out claiming native package staging ticket in ${lockRoot}`,
          );
        }
      }
    }
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function withNativeStageLock(rootDir, fn) {
  const lockRoot = nativeStageLockRoot(rootDir);
  fs.mkdirSync(lockRoot, { recursive: true });
  const deadline = Date.now() + NATIVE_LOCK_TIMEOUT_MS;
  const mySeq = claimMonotonicTicket(lockRoot, deadline);

  try {
    while (true) {
      const { activeSeqs } = listTickets(lockRoot);
      const headSeq = activeSeqs[0];
      if (headSeq === mySeq) {
        break;
      }
      if (headSeq !== undefined && headSeq < mySeq) {
        const headLockPath = path.join(
          lockRoot,
          `${formatTicketSeq(headSeq)}.lock`,
        );
        // Marking a confirmed-dead ticket `<headSeq>.done` is monotone and
        // generation-bound: it can never affect any newer live ticket (> headSeq).
        if (isTicketStale(headLockPath)) {
          markTicketDone(lockRoot, headSeq);
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for native package staging lock in ${lockRoot}`,
        );
      }
      sleepSync(NATIVE_LOCK_POLL_MS);
    }
    return fn();
  } finally {
    markTicketDone(lockRoot, mySeq);
    pruneStaleTicketTemps(lockRoot);
  }
}

function recoverInterruptedNativeSwap(rootDir, nativeOutDir) {
  const backupDir = path.join(rootDir, '.dist-native-backup');
  if (!fs.existsSync(nativeOutDir) && fs.existsSync(backupDir)) {
    fs.renameSync(backupDir, nativeOutDir);
  } else if (fs.existsSync(nativeOutDir) && fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
  // Holding .dist-native.lock guarantees any leftover staging directory belongs
  // to an earlier terminated invocation.
  for (const entry of fs.readdirSync(rootDir)) {
    if (entry.startsWith('.dist-native-staging-')) {
      fs.rmSync(path.join(rootDir, entry), { recursive: true, force: true });
    }
  }
}

export function swapStagedNativeDir(stagingDir, nativeOutDir) {
  const backupDir = path.join(
    path.dirname(nativeOutDir),
    '.dist-native-backup',
  );
  if (!fs.existsSync(nativeOutDir) && fs.existsSync(backupDir)) {
    fs.renameSync(backupDir, nativeOutDir);
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
  let backedUp = false;
  try {
    if (fs.existsSync(nativeOutDir)) {
      fs.renameSync(nativeOutDir, backupDir);
      backedUp = true;
    }
    fs.renameSync(stagingDir, nativeOutDir);
  } catch (error) {
    if (backedUp && !fs.existsSync(nativeOutDir) && fs.existsSync(backupDir)) {
      fs.renameSync(backupDir, nativeOutDir);
    }
    throw error;
  }
  if (backedUp) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

function stageNativePlatformPackages(rootDir, distDir) {
  const rootPackageJson = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'),
  );
  const nativeOutDir = path.join(rootDir, 'dist-native');

  withNativeStageLock(rootDir, () => {
    recoverInterruptedNativeSwap(rootDir, nativeOutDir);

    const stagingDir = fs.mkdtempSync(
      path.join(rootDir, '.dist-native-staging-'),
    );

    try {
      for (const spec of NATIVE_PLATFORM_SPECS) {
        const pkgDir = path.join(stagingDir, spec.id);
        fs.mkdirSync(pkgDir, { recursive: true });

        for (const { tool, binaryName, extraFiles } of NATIVE_VENDOR_TOOLS) {
          const leaf = binaryName(spec.os);
          const source = resolveNativeBinarySource(
            rootDir,
            distDir,
            nativeOutDir,
            spec,
            tool,
            leaf,
            rootPackageJson.version,
          );
          const required = spec.requiredTools.includes(tool);
          if (!source) {
            if (required) {
              throw new Error(
                `Required native binary not found for ${spec.packageName}: vendor/${tool}/${spec.vendorDir}/${leaf}`,
              );
            }
            continue;
          }

          const destBinary = path.join(
            pkgDir,
            'vendor',
            tool,
            spec.vendorDir,
            leaf,
          );
          fs.mkdirSync(path.dirname(destBinary), { recursive: true });
          fs.copyFileSync(source.binaryPath, destBinary);
          if (spec.os !== 'win32' && process.platform !== 'win32') {
            fs.chmodSync(destBinary, 0o755);
          }

          for (const extra of extraFiles) {
            const srcExtra = resolveNativeExtraFileSource(
              rootDir,
              distDir,
              nativeOutDir,
              spec,
              tool,
              extra,
              rootPackageJson.version,
            );
            if (!srcExtra) {
              throw new Error(
                `Required native asset not found for ${spec.packageName}: vendor/${tool}/${extra}`,
              );
            }
            const destExtra = path.join(pkgDir, 'vendor', tool, extra);
            fs.copyFileSync(srcExtra, destExtra);
          }
        }

        const licenseSrc = path.join(rootDir, 'LICENSE');
        if (fs.existsSync(licenseSrc)) {
          fs.copyFileSync(licenseSrc, path.join(pkgDir, 'LICENSE'));
        }

        fs.writeFileSync(
          path.join(pkgDir, 'README.md'),
          `# ${spec.packageName}\n\nPlatform native binaries (${spec.os}-${spec.cpu}) for \`@qwen-code/qwen-code\`.\n`,
        );

        const nativeManifest = {
          name: spec.packageName,
          version: rootPackageJson.version,
          description: `Platform native binaries for @qwen-code/qwen-code (${spec.id})`,
          repository: rootPackageJson.repository,
          license: rootPackageJson.license,
          os: [spec.os],
          cpu: [spec.cpu],
          files: ['vendor', 'LICENSE', 'README.md'],
          engines: rootPackageJson.engines,
        };
        fs.writeFileSync(
          path.join(pkgDir, 'package.json'),
          JSON.stringify(nativeManifest, null, 2) + '\n',
        );
      }

      swapStagedNativeDir(stagingDir, nativeOutDir);
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw error;
    }

    for (const { tool } of NATIVE_VENDOR_TOOLS) {
      fs.rmSync(path.join(distDir, 'vendor', tool), {
        recursive: true,
        force: true,
      });
    }
  });
}

function assertNoSensitivePackageScanLiterals(distDir) {
  for (const filePath of listTextPackageFiles(distDir)) {
    const contents = fs.readFileSync(filePath, 'utf8');
    const lowerContents = contents.toLowerCase();
    for (const literal of PACKAGE_SCAN_FORBIDDEN_LITERALS) {
      if (!lowerContents.includes(literal.toLowerCase())) continue;
      const relativePath = path.relative(distDir, filePath);
      throw new Error(
        `Prepared package contains forbidden string "${literal}" in ${relativePath}`,
      );
    }
  }
}

function listTextPackageFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTextPackageFiles(entryPath));
    } else if (entry.isFile() && PACKAGE_TEXT_FILE_RE.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

function assertPreparedPackageSize(distDir, maxUnpackedBytes) {
  const packageFiles = collectPreparedPackageFiles(distDir);
  let unpackedBytes = 0;
  for (const filePath of packageFiles) {
    unpackedBytes += fs.statSync(filePath).size;
  }
  if (unpackedBytes <= maxUnpackedBytes) return;
  throw new Error(
    `Prepared package unpacked size ${unpackedBytes} bytes exceeds ${maxUnpackedBytes} bytes`,
  );
}

function collectPreparedPackageFiles(distDir) {
  const distPackageJson = JSON.parse(
    fs.readFileSync(path.join(distDir, 'package.json'), 'utf8'),
  );
  const packageFiles = new Set([path.join(distDir, 'package.json')]);

  for (const entry of distPackageJson.files ?? []) {
    if (entry === '*.sb') {
      for (const fileName of fs.readdirSync(distDir)) {
        if (fileName.endsWith('.sb')) {
          packageFiles.add(path.join(distDir, fileName));
        }
      }
      continue;
    }

    const entryPath = path.join(distDir, entry);
    if (!fs.existsSync(entryPath)) continue;
    collectFiles(entryPath, packageFiles);
  }

  return packageFiles;
}

function collectFiles(entryPath, output) {
  const stat = fs.statSync(entryPath);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(entryPath)) {
      collectFiles(path.join(entryPath, entry), output);
    }
  } else if (stat.isFile()) {
    output.add(entryPath);
  }
}

function printPackageStructure(distDir) {
  console.log('\n✅ Package prepared for publishing at dist/');
  console.log('\nPackage structure:');
  // Use Node.js to list directory contents (cross-platform)
  const distFiles = fs.readdirSync(distDir);
  for (const file of distFiles) {
    const filePath = path.join(distDir, file);
    const stats = fs.statSync(filePath);
    const size = stats.isDirectory() ? '<DIR>' : formatBytes(stats.size);
    console.log(`  ${size.padEnd(12)} ${file}`);
  }
}

function copyRecursiveSync(src, dest) {
  const stats = fs.statSync(src);
  if (stats.isDirectory()) {
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
    }
    const entries = fs.readdirSync(src);
    for (const entry of entries) {
      const srcPath = path.join(src, entry);
      const destPath = path.join(dest, entry);
      copyRecursiveSync(srcPath, destPath);
    }
  } else {
    fs.copyFileSync(src, dest);
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
