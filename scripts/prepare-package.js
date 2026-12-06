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

import { spawn } from 'node:child_process';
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
// The 160 MiB cap shipped with 485,056 bytes of headroom on 2026-12-03; the JS
// REPL host (+210,668), the session-scan binaries (+148,273 net), the renderer
// chunks (+94,182), and locales, user docs, and Web Shell assets (+90,970)
// then pushed main's installed-npm prepare to 167,831,197 bytes, which skipped
// all nine acceptance cases. That is
// first-party feature payload, not a dependency regression, and a worktree
// build of the same tree measures 82,850 bytes lower, so the lane's absolute
// number is what this constant tracks. 161 MiB leaves 989,539 bytes to the cap.
const DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES = 161 * 1024 * 1024;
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
const NATIVE_LOCK_TMP_PRUNE_AGE_MS = 5 * 60_000;
const NATIVE_LOCK_POLL_MS = 25;
// Child helper holding an OS-kernel-released socket (relative Unix domain
// socket inside `<rootDir>/.dist-native-locks` on POSIX, named pipe on Windows)
// coupled to its parent's stdin pipe. Kernel FD teardown on exit or SIGKILL
// guarantees dead holders become ENOENT/ECONNREFUSED immediately without PID,
// /proc, ps, TZ, or age heuristics; live/SIGSTOPped holders stay bound.
const NATIVE_LOCK_HELPER_SCRIPT = `
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const [lockRoot, readyFile, timeoutStr] = process.argv.slice(1);
const timeoutMs = Number(timeoutStr) || 30000;
const deadline = Date.now() + timeoutMs;
const isWin = process.platform === 'win32';
const rand = crypto.randomBytes(6).toString('hex');
const endpoint = isWin
  ? '\\\\\\\\.\\\\pipe\\\\qwen-native-lock-' +
    crypto.createHash('sha256').update(lockRoot).digest('hex').slice(0, 16) +
    '-' + process.pid + '-' + rand
  : '.s-' + process.pid + '-' + rand;

const pad = (n) => String(n).padStart(15, '0');
let mySeq = null;
let exiting = false;

const server = net.createServer((sock) => {
  sock.end();
  sock.destroy();
});

function cleanupAndExit(code) {
  if (exiting) return;
  exiting = true;
  if (mySeq !== null) {
    try {
      const donePath = path.join(lockRoot, pad(mySeq) + '.done');
      fs.closeSync(fs.openSync(donePath, 'a'));
    } catch {}
  }
  const finish = () => {
    if (!isWin) {
      try { fs.rmSync(path.join(lockRoot, endpoint), { force: true }); } catch {}
    }
    process.exit(code);
  };
  try { server.close(finish); } catch { finish(); }
  setTimeout(finish, 150).unref();
}

process.stdin.resume();
process.stdin.on('end', () => cleanupAndExit(0));
process.stdin.on('close', () => cleanupAndExit(0));
process.on('uncaughtException', (err) => {
  try { writeReady('ERR\\n' + (err && err.message ? err.message : String(err)) + '\\n'); } catch {}
  cleanupAndExit(1);
});

function writeReady(content) {
  const tmp = readyFile + '.tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, readyFile);
}

function listTickets() {
  const locks = [];
  const dones = new Set();
  let maxSeq = 0;
  for (const name of fs.readdirSync(lockRoot)) {
    const m = /^(\\d+)\\.(lock|done)$/.exec(name);
    if (!m) continue;
    const seq = Number(m[1]);
    if (seq > maxSeq) maxSeq = seq;
    if (m[2] === 'lock') locks.push(seq);
    else dones.add(seq);
  }
  locks.sort((a, b) => a - b);
  return { maxSeq, active: locks.filter((s) => !dones.has(s)) };
}

function claimTicket() {
  const tmpFile = path.join(lockRoot, '.tmp-' + process.pid + '-' + rand);
  fs.writeFileSync(tmpFile, JSON.stringify({ endpoint }) + '\\n');
  try {
    while (true) {
      const { maxSeq } = listTickets();
      const candidate = maxSeq + 1;
      try {
        fs.linkSync(tmpFile, path.join(lockRoot, pad(candidate) + '.lock'));
        return candidate;
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        throw err;
      }
    }
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
  }
}

function isValidEndpoint(targetEndpoint) {
  if (typeof targetEndpoint !== 'string') return false;
  return isWin
    ? /^\\\\\\\\\\.\\\\pipe\\\\qwen-native-lock-[a-zA-Z0-9-]+$/.test(targetEndpoint)
    : /^\\.s-[a-zA-Z0-9-]+$/.test(targetEndpoint);
}

function probeEndpointDead(targetEndpoint) {
  return new Promise((resolve) => {
    if (!isValidEndpoint(targetEndpoint)) {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (dead) => {
      if (settled) return;
      settled = true;
      resolve(dead);
    };
    const sock = net.connect(targetEndpoint);
    sock.setTimeout(500);
    sock.once('connect', () => { sock.destroy(); done(false); });
    sock.once('timeout', () => { sock.destroy(); done(false); });
    sock.once('error', (err) => {
      sock.destroy();
      const code = err && err.code;
      done(code === 'ECONNREFUSED' || code === 'ENOENT');
    });
  });
}

async function waitTurn() {
  while (!exiting) {
    const { active } = listTickets();
    const head = active[0];
    if (head === mySeq) {
      writeReady('OK\\n' + mySeq + '\\n' + endpoint + '\\n');
      return;
    }
    if (head !== undefined && head < mySeq) {
      let headEndpoint = null;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(lockRoot, pad(head) + '.lock'), 'utf8'),
        );
        headEndpoint = parsed && parsed.endpoint;
      } catch {}
      if (await probeEndpointDead(headEndpoint)) {
        try {
          fs.closeSync(fs.openSync(path.join(lockRoot, pad(head) + '.done'), 'a'));
        } catch {}
        if (!isWin && isValidEndpoint(headEndpoint)) {
          try { fs.rmSync(path.join(lockRoot, headEndpoint), { force: true }); } catch {}
        }
        continue;
      }
    }
    if (Date.now() >= deadline) {
      writeReady('ERR\\nTimed out waiting for native package staging lock in ' + lockRoot + '\\n');
      cleanupAndExit(1);
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

server.once('error', (err) => {
  try { writeReady('ERR\\n' + (err && err.message ? err.message : String(err)) + '\\n'); } catch {}
  cleanupAndExit(1);
});

server.listen(endpoint, () => {
  // Ignore transient incoming probe socket errors once bound so the idle
  // helper never exits unexpectedly while the parent holds the critical section.
  server.on('error', () => {});
  try {
    mySeq = claimTicket();
  } catch (err) {
    try { writeReady('ERR\\n' + (err && err.message ? err.message : String(err)) + '\\n'); } catch {}
    cleanupAndExit(1);
    return;
  }
  waitTurn().catch((err) => {
    try { writeReady('ERR\\n' + (err && err.message ? err.message : String(err)) + '\\n'); } catch {}
    cleanupAndExit(1);
  });
});
`;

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

function formatTicketSeq(seq) {
  return String(seq).padStart(15, '0');
}

function markTicketDone(lockRoot, seq) {
  const donePath = path.join(lockRoot, `${formatTicketSeq(seq)}.done`);
  fs.closeSync(fs.openSync(donePath, 'a'));
}

function pruneStaleTicketTemps(lockRoot) {
  // Never prune numbered .lock/.done files so ticket numbers stay strictly
  // monotonic and no delayed process can ever reuse a retired sequence number.
  // Only clean orphaned .tmp-*/.ready-* files left by killed processes.
  try {
    const cutoff = Date.now() - NATIVE_LOCK_TMP_PRUNE_AGE_MS;
    for (const name of fs.readdirSync(lockRoot)) {
      if (!name.startsWith('.tmp-') && !name.startsWith('.ready-')) continue;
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

function withNativeStageLock(rootDir, fn) {
  const lockRoot = nativeStageLockRoot(rootDir);
  fs.mkdirSync(lockRoot, { recursive: true });
  const readyFile = path.join(
    lockRoot,
    `.ready-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const helperEnv = { ...process.env };
  delete helperEnv.NODE_OPTIONS;
  const child = spawn(
    process.execPath,
    [
      '-e',
      NATIVE_LOCK_HELPER_SCRIPT,
      lockRoot,
      readyFile,
      String(NATIVE_LOCK_TIMEOUT_MS),
    ],
    {
      cwd: lockRoot,
      env: helperEnv,
      stdio: ['pipe', 'ignore', 'ignore'],
    },
  );
  let spawnError = null;
  child.on('error', (error) => {
    spawnError = error;
  });
  child.stdin?.on('error', () => {});
  let mySeq = null;
  const hardDeadline = Date.now() + NATIVE_LOCK_TIMEOUT_MS + 5_000;

  try {
    while (!fs.existsSync(readyFile)) {
      if (spawnError) {
        throw new Error(
          `Native package staging lock helper failed to spawn: ${spawnError.message}`,
        );
      }
      if (Date.now() >= hardDeadline) {
        throw new Error(
          `Timed out waiting for native package staging lock in ${lockRoot} (helper pid=${child.pid ?? 'none'}, exitCode=${child.exitCode ?? 'running'})`,
        );
      }
      // Synchronous writeSync probe on the helper's stdin pipe detects helper
      // death immediately (EPIPE) even while the parent's event loop is blocked
      // and the helper has not yet been reaped.
      const stdinFd = child.stdin?._handle?.fd;
      if (typeof stdinFd === 'number' && stdinFd >= 0) {
        try {
          fs.writeSync(stdinFd, '\n');
        } catch (error) {
          if (error?.code !== 'EAGAIN' && error?.code !== 'EWOULDBLOCK') {
            if (fs.existsSync(readyFile)) break;
            throw new Error(
              `Native package staging lock helper exited unexpectedly in ${lockRoot} (${error?.code ?? error?.message})`,
            );
          }
        }
      }
      sleepSync(NATIVE_LOCK_POLL_MS);
    }

    const reply = fs.readFileSync(readyFile, 'utf-8');
    if (reply.startsWith('ERR\n')) {
      throw new Error(reply.slice(4).trim());
    }
    const match = /^OK\n(\d+)\n([^\n]+)\n$/.exec(reply);
    if (!match) {
      throw new Error(`Unexpected native staging lock reply: ${reply.trim()}`);
    }
    mySeq = Number(match[1]);
    const myEndpoint = match[2];
    const myDonePath = path.join(lockRoot, `${formatTicketSeq(mySeq)}.done`);
    const assertLockHeld = (stage) => {
      if (fs.existsSync(myDonePath)) {
        throw new Error(
          `Native package staging lock lost before ${stage} (ticket ${mySeq} was retired)`,
        );
      }
      if (
        process.platform !== 'win32' &&
        !fs.existsSync(path.join(lockRoot, myEndpoint))
      ) {
        throw new Error(
          `Native package staging lock lost before ${stage} (socket ${myEndpoint} removed)`,
        );
      }
      const stdinFd = child.stdin?._handle?.fd;
      if (typeof stdinFd === 'number' && stdinFd >= 0) {
        try {
          fs.writeSync(stdinFd, '\n');
        } catch (error) {
          if (error?.code !== 'EAGAIN' && error?.code !== 'EWOULDBLOCK') {
            throw new Error(
              `Native package staging lock helper exited before ${stage} (${error?.code ?? error?.message})`,
            );
          }
        }
      }
    };
    return fn(assertLockHeld);
  } finally {
    if (mySeq !== null) {
      markTicketDone(lockRoot, mySeq);
    }
    try {
      child.stdin?.end();
      child.stdin?.unref();
    } catch {
      // Pipe already closed.
    }
    child.unref();
    fs.rmSync(readyFile, { force: true });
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
  // Holding the <rootDir>/.dist-native-locks monotonic ticket lock guarantees
  // any leftover staging directory belongs to an earlier terminated invocation.
  for (const entry of fs.readdirSync(rootDir)) {
    if (entry.startsWith('.dist-native-staging-')) {
      fs.rmSync(path.join(rootDir, entry), { recursive: true, force: true });
    }
  }
}

export function swapStagedNativeDir(
  stagingDir,
  nativeOutDir,
  assertLockHeld = () => {},
) {
  const backupDir = path.join(
    path.dirname(nativeOutDir),
    '.dist-native-backup',
  );
  assertLockHeld('swap-backup');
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
    assertLockHeld('swap-commit');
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

  withNativeStageLock(rootDir, (assertLockHeld) => {
    assertLockHeld('recovery');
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

      swapStagedNativeDir(stagingDir, nativeOutDir, assertLockHeld);
    } catch (error) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      throw error;
    }

    assertLockHeld('vendor-cleanup');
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
