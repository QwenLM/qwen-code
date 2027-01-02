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

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MessageChannel,
  receiveMessageOnPort,
  Worker,
} from 'node:worker_threads';
import semver from 'semver';
import os from 'node:os';
import {
  NPM_BUN_OPTIONAL_DEPENDENCIES,
  NPM_OPENTUI_NATIVE_ASSETS,
  OPENTUI_COMMON_ASSETS,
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
// number is what this constant tracks. 161 MiB left 989,539 bytes to the cap.
// Web Shell precompressed .gz companions retained by host-runtime builds plus
// continued renderer, Web Shell, and bundled asset growth pushed the 2026-12-23
// Desktop checks run to 170,436,704 bytes; a worktree build of d8bf86d8b36e
// measures 170,486,395 bytes. 164 MiB left 1,480,069 bytes to the cap.
// Shipped Web Shell workspace file browsing/previews and PR panel asset growth
// pushed the 2026-12-25 nightly release run 51848154511 at e514f8ac2219 to
// 172,159,631 bytes (and tui-parity run 51835588887 at 3e4f082a8fc7 to
// 172,159,479 bytes). 168 MiB left 4,001,137 bytes to the cap.
// Continued first-party Web Shell and renderer growth pushed main's 2026-12-28
// E2E docker-sandbox prepare run 52304702855 at 9d3da31b53 to 176,234,855
// bytes, over the cap. 172 MiB leaves 4,120,217 bytes to the cap.
export const DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES = 172 * 1024 * 1024;
export const DEFAULT_MAX_NEXT_NPM_PACKAGE_UNPACKED_BYTES = 220 * 1024 * 1024;
// Host-runtime builds (`--host-runtime`, npmDistribution: false) retain all
// cross-platform binaries in dist/vendor (~26 MiB) that npm distribution splits
// into per-platform optional packages. On 2026-12-25, bc78b8c5a67c reached
// 172,082,182 bytes in managed-runtime packaging, exceeding the then-164 MiB
// npm cap. Track host-runtime separately at 180 MiB (188,743,680 bytes) so the
// npm tarball budget stays strict at 172 MiB while giving host-runtime builds
// ~15.9 MiB of headroom.
const DEFAULT_MAX_HOST_RUNTIME_UNPACKED_BYTES = 180 * 1024 * 1024;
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
const NATIVE_STAGING_TICKET_RE = /^\.dist-native-staging-(\d+)-/;
// Same-process worker thread holding an OS-kernel-released socket inside the
// shared workspace (<rootDir>/.dist-native-locks/.s-<pid>-<rand> on POSIX,
// named pipe on Windows). Never touches /tmp or TMPDIR so isolated or read-only
// /tmp environments cannot diverge or fail. When a POSIX workspace path exceeds
// the 96-byte sun_path safety margin, an ephemeral binder with cwd=lockRoot
// binds the 22-byte relative socket, transfers the listening net.Server handle
// via SCM_RIGHTS IPC, and exits before ticket acquisition; deep-path probes
// likewise connect using a relative path with cwd=lockRoot. Successor-only
// probing with bounded exponential backoff avoids exhausting macOS's 128-entry
// AF_UNIX listen backlog during long SIGSTOP pauses.
const NATIVE_LOCK_WORKER_SCRIPT = `
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { workerData } = require('node:worker_threads');

const { lockRoot, timeoutMs, port, signal } = workerData;
const deadline = Date.now() + (Number(timeoutMs) || 30000);
const isWin = process.platform === 'win32';
const rand = crypto.randomBytes(6).toString('hex');
const lockHash = crypto.createHash('sha256').update(lockRoot).digest('hex').slice(0, 16);
const shortRel = '.s-' + process.pid + '-' + rand;
const inLockRootPath = path.join(lockRoot, shortRel);

const endpoint = isWin
  ? '\\\\\\\\.\\\\pipe\\\\qwen-native-lock-' + lockHash + '-' + process.pid + '-' + rand
  : shortRel;
const listenPath = isWin ? endpoint : inLockRootPath;

const BINDER_SCRIPT = [
  "const net = require('node:net');",
  'const ep = process.argv[1];',
  "process.on('disconnect', () => process.exit(1));",
  'const s = net.createServer();',
  "s.once('error', (e) => { try { process.send({ ok: false, err: e.message }, () => process.exit(1)); } catch { process.exit(1); } });",
  's.listen(ep, () => {',
  // Send the raw libuv Pipe handle instead of the net.Server wrapper. In
  // Node 22, receiving a net.Server over IPC creates a second Pipe wrapper on
  // the same OS fd and leaves the original Pipe orphaned, causing a later
  // double-close (EBADF) on any fd the main thread reuses during worker exit.
  '  process.send({ ok: true }, s._handle, { keepOpen: true }, () => process.exit(0));',
  '});',
].join('\\n');

const PROBER_SCRIPT = [
  "const net = require('node:net');",
  'const sock = net.connect(process.argv[1]);',
  'sock.setTimeout(500);',
  "sock.once('connect', () => { sock.destroy(); process.exit(0); });",
  "sock.once('timeout', () => { sock.destroy(); process.exit(2); });",
  "sock.once('error', (e) => { sock.destroy(); process.exit(e && (e.code === 'ECONNREFUSED' || e.code === 'ENOENT') ? 42 : 3); });",
].join('\\n');

const pad = (n) => String(n).padStart(15, '0');
let mySeq = null;
let exiting = false;
let replied = false;
let bound = false;
let server = null;
let pipeHandle = null;
let activeChild = null;

function sendReply(payload) {
  if (replied) return;
  replied = true;
  port.postMessage(payload);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

function resolveEndpointPath(targetEndpoint) {
  if (typeof targetEndpoint !== 'string') return null;
  if (isWin) {
    return /^\\\\\\\\\\.\\\\pipe\\\\qwen-native-lock-[a-zA-Z0-9-]+$/.test(targetEndpoint)
      ? targetEndpoint
      : null;
  }
  if (/^\\.s-[a-zA-Z0-9-]+$/.test(targetEndpoint)) {
    return path.join(lockRoot, targetEndpoint);
  }
  return null;
}

function unlinkDeadSocket(targetEndpoint) {
  if (isWin) return;
  const resolved = resolveEndpointPath(targetEndpoint);
  if (!resolved) return;
  try {
    if (fs.lstatSync(resolved).isSocket()) {
      fs.unlinkSync(resolved);
    }
  } catch {}
}

function onConnection(sock) {
  sock.on('error', () => {});
  sock.end();
  sock.destroy();
}

function cleanupAndExit(code) {
  if (exiting) return;
  exiting = true;
  if (activeChild) {
    try { activeChild.kill('SIGKILL'); } catch {}
    activeChild = null;
  }
  if (mySeq !== null) {
    try {
      const donePath = path.join(lockRoot, pad(mySeq) + '.done');
      fs.closeSync(fs.openSync(donePath, 'a'));
    } catch {}
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (bound) {
      unlinkDeadSocket(endpoint);
    }
    try { port.close(); } catch {}
    Atomics.store(signal, 1, 1);
    Atomics.notify(signal, 1);
    if (code !== 0) {
      process.exit(code);
    }
  };
  if (pipeHandle) {
    try { pipeHandle.close(finish); } catch { finish(); }
    setTimeout(finish, 150).unref();
  } else if (server) {
    try { server.close(() => setImmediate(finish)); } catch { finish(); }
    setTimeout(finish, 150).unref();
  } else {
    finish();
  }
}

port.on('message', () => cleanupAndExit(0));
port.on('close', () => cleanupAndExit(0));
process.on('uncaughtException', (err) => {
  try {
    sendReply({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  } catch {}
  cleanupAndExit(1);
});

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

function probeRelativeSocketDead(targetEndpoint) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (dead) => {
      if (settled) return;
      settled = true;
      resolve(dead);
    };
    const child = spawn(process.execPath, ['-e', PROBER_SCRIPT, targetEndpoint], {
      cwd: lockRoot,
      env: process.env,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    activeChild = child;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done(false);
    }, 1500);
    timer.unref();
    child.once('error', () => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      done(false);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      done(code === 42);
    });
  });
}

function probeEndpointDead(targetEndpoint) {
  return new Promise((resolve) => {
    const resolved = resolveEndpointPath(targetEndpoint);
    if (!resolved) {
      resolve(false);
      return;
    }
    if (!isWin) {
      let stat;
      try {
        stat = fs.lstatSync(resolved);
      } catch (err) {
        resolve(Boolean(err && err.code === 'ENOENT'));
        return;
      }
      if (!stat.isSocket()) {
        resolve(false);
        return;
      }
      if (Buffer.byteLength(resolved) > 96) {
        probeRelativeSocketDead(targetEndpoint).then(resolve);
        return;
      }
    }
    let settled = false;
    const done = (dead) => {
      if (settled) return;
      settled = true;
      resolve(dead);
    };
    const sock = net.connect(resolved);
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
  let probedSeq = null;
  let nextProbeAt = 0;
  let probeIntervalMs = 250;

  while (!exiting) {
    const { active } = listTickets();
    const myIndex = active.indexOf(mySeq);
    if (myIndex === 0) {
      sendReply({ ok: true, seq: mySeq, endpoint, listenPath });
      return;
    }
    if (myIndex === -1) {
      sendReply({
        ok: false,
        error: 'Native package staging lock ticket ' + mySeq + ' was retired before acquisition',
      });
      cleanupAndExit(1);
      return;
    }
    const prevSeq = active[myIndex - 1];
    if (prevSeq !== probedSeq) {
      probedSeq = prevSeq;
      nextProbeAt = 0;
      probeIntervalMs = 250;
    }
    if (Date.now() >= nextProbeAt) {
      let prevEndpoint = null;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(lockRoot, pad(prevSeq) + '.lock'), 'utf8'),
        );
        prevEndpoint = parsed && parsed.endpoint;
      } catch {}
      if (await probeEndpointDead(prevEndpoint)) {
        try {
          fs.closeSync(fs.openSync(path.join(lockRoot, pad(prevSeq) + '.done'), 'a'));
        } catch {}
        unlinkDeadSocket(prevEndpoint);
        probedSeq = null;
        continue;
      }
      nextProbeAt = Date.now() + probeIntervalMs;
      probeIntervalMs = Math.min(probeIntervalMs * 2, 2000);
    }
    if (Date.now() >= deadline) {
      sendReply({
        ok: false,
        error: 'Timed out waiting for native package staging lock in ' + lockRoot,
      });
      cleanupAndExit(1);
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

function startQueue() {
  try {
    mySeq = claimTicket();
  } catch (err) {
    sendReply({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
    cleanupAndExit(1);
    return;
  }
  waitTurn().catch((err) => {
    sendReply({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
    cleanupAndExit(1);
  });
}

if (!isWin && Buffer.byteLength(listenPath) > 96) {
  const binder = spawn(process.execPath, ['-e', BINDER_SCRIPT, endpoint], {
    cwd: lockRoot,
    env: process.env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  activeChild = binder;
  let bindErr = null;
  binder.on('message', (msg, handle) => {
    if (msg && msg.ok && handle && typeof handle.close === 'function') {
      pipeHandle = handle;
      bound = true;
      pipeHandle.onconnection = (_err, clientHandle) => {
        if (clientHandle) {
          try { clientHandle.close(); } catch {}
        }
      };
      if (typeof pipeHandle.listen === 'function') {
        const listenRc = pipeHandle.listen(511);
        if (typeof listenRc === 'number' && listenRc < 0) {
          bindErr = 'Native staging lock pipe listen failed with code ' + listenRc;
        }
      }
    } else if (msg && msg.err) {
      bindErr = msg.err;
    }
  });
  binder.once('error', (err) => {
    if (activeChild === binder) activeChild = null;
    sendReply({ ok: false, error: err && err.message ? err.message : String(err) });
    cleanupAndExit(1);
  });
  binder.once('close', (code) => {
    if (activeChild === binder) activeChild = null;
    if (exiting) return;
    if (!bound || bindErr) {
      sendReply({
        ok: false,
        error: bindErr || 'Native staging lock socket binder exited with code ' + code,
      });
      cleanupAndExit(1);
      return;
    }
    startQueue();
  });
} else {
  server = net.createServer(onConnection);
  server.once('error', (err) => {
    sendReply({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
    cleanupAndExit(1);
  });
  server.listen(listenPath, () => {
    bound = true;
    server.on('error', () => {});
    startQueue();
  });
}
`;

export function parsePreparePackageArgs(argv = process.argv.slice(2)) {
  let hostRuntime = false;
  let nextPackage = false;
  let packageVersion;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host-runtime') {
      hostRuntime = true;
    } else if (arg === '--next-package') {
      nextPackage = true;
    } else if (arg === '--package-version') {
      packageVersion = argv[++i];
      if (!packageVersion || packageVersion.startsWith('--')) {
        throw new Error('--package-version requires a version string');
      }
    } else if (arg.startsWith('--package-version=')) {
      packageVersion = arg.slice('--package-version='.length);
      if (!packageVersion) {
        throw new Error('--package-version requires a version string');
      }
    }
  }
  return { hostRuntime, nextPackage, packageVersion };
}

export function preparePackage({
  rootDir = defaultRootDir,
  requireNativeAudioCapture = process.env
    .QWEN_REQUIRE_AUDIO_CAPTURE_PREBUILD === '1',
  maxPackageUnpackedBytes,
  opentuiModulesDir,
  npmDistribution = true,
  nextPackage = false,
  packageVersion,
} = {}) {
  rootDir = path.resolve(rootDir);
  const distDir = path.join(rootDir, 'dist');
  const npmBudget = nextPackage
    ? DEFAULT_MAX_NEXT_NPM_PACKAGE_UNPACKED_BYTES
    : DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES;
  const hostOverhead = npmDistribution
    ? 0
    : DEFAULT_MAX_HOST_RUNTIME_UNPACKED_BYTES -
      DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES;

  verifyBundleArtifacts(rootDir, distDir, { nextPackage });
  if (npmDistribution) {
    prepareNpmOpenTuiAssets(distDir, opentuiModulesDir);
    stageNativePlatformPackages(rootDir, distDir);
  } else {
    pruneHostRuntimeWebShellBrotli(distDir);
  }
  copyDocumentationFiles(rootDir, distDir);
  copyLocales(rootDir, distDir);
  copyExtensionExamples(rootDir, distDir);
  verifyNativeAudioCapturePackage(rootDir, distDir, {
    required: requireNativeAudioCapture,
  });
  writeDistPackageJson(rootDir, distDir, npmDistribution, {
    nextPackage,
    packageVersion,
  });
  assertNoSensitivePackageScanLiterals(distDir);
  assertPreparedPackageSize(
    distDir,
    maxPackageUnpackedBytes ?? npmBudget + hostOverhead,
  );
  printPackageStructure(distDir);
}

if (isDirectRun()) {
  const { hostRuntime, nextPackage, packageVersion } =
    parsePreparePackageArgs();
  if (hostRuntime) {
    preparePackage({ npmDistribution: false, nextPackage, packageVersion });
  } else {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-npm-opentui-'));
    try {
      const opentuiModulesDir = stageOpenTuiPackages(
        defaultRootDir,
        staging,
        Object.keys(NPM_OPENTUI_NATIVE_ASSETS),
      );
      preparePackage({ opentuiModulesDir, nextPackage, packageVersion });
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

function verifyBundleArtifacts(rootDir, distDir, { nextPackage = false } = {}) {
  const requiredPaths = [
    path.join(distDir, 'cli.js'),
    path.join(distDir, 'execution-worker.js'),
    path.join(distDir, 'managed-workspace-github-identity.mjs'),
    path.join(distDir, 'mem0', 'main.js'),
    path.join(distDir, 'mem0', 'write-confirmation.js'),
    path.join(distDir, 'worker-gateway', 'cli.js'),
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

  if (nextPackage) {
    const nextRequiredPaths = [
      path.join(distDir, 'qwen-next.js'),
      path.join(distDir, 'codemode-worker.mjs'),
      path.join(distDir, 'pdf-process.mjs'),
      path.join(distDir, 'builtin'),
      path.join(distDir, 'pdfium', 'pdfium.esm.wasm'),
    ];
    for (const requiredPath of nextRequiredPaths) {
      if (!fs.existsSync(requiredPath)) {
        throw new Error(
          `Required next package artifact not found: ${requiredPath}`,
        );
      }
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
    'serve',
    'src',
    'support',
    'i18n',
    'locales',
  );
  const localesDestDir = path.join(distDir, 'locales');

  if (fs.existsSync(localesSourceDir)) {
    fs.rmSync(localesDestDir, { recursive: true, force: true });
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
    fs.rmSync(extensionExamplesDestDir, { recursive: true, force: true });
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

function resolveHarnessOptionalDependencyVersion(
  rootDir,
  workspaceRelDir,
  packageName,
) {
  const workspaceDir = path.join(rootDir, workspaceRelDir);
  const manifestPath = fs.existsSync(path.join(workspaceDir, 'package.json'))
    ? path.join(workspaceDir, 'package.json')
    : path.join(defaultRootDir, workspaceRelDir, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  const declared =
    manifest.dependencies?.[packageName] ??
    manifest.optionalDependencies?.[packageName];

  const searchStart = fs.existsSync(workspaceDir) ? workspaceDir : rootDir;
  let installedVersion;
  for (let dir = searchStart; ; dir = path.dirname(dir)) {
    const candidate = path.join(
      dir,
      'node_modules',
      packageName,
      'package.json',
    );
    if (fs.existsSync(candidate)) {
      installedVersion = JSON.parse(
        fs.readFileSync(candidate, 'utf-8'),
      ).version;
      break;
    }
    if (dir === rootDir || path.dirname(dir) === dir) break;
  }

  if (installedVersion) {
    if (declared && !semver.satisfies(installedVersion, declared)) {
      throw new Error(
        `${packageName} is not installed at a version ${workspaceRelDir} accepts ` +
          `(installed ${installedVersion}, ` +
          `${workspaceRelDir} declares ${declared})`,
      );
    }
    return installedVersion;
  }

  const fallback =
    typeof declared === 'string'
      ? (semver.valid(declared) ?? semver.minVersion(declared)?.version)
      : null;
  if (!fallback) {
    throw new Error(
      `Cannot resolve exact version for ${packageName} from ${manifestPath}`,
    );
  }
  return fallback;
}

function writeDistPackageJson(
  rootDir,
  distDir,
  npmDistribution,
  { nextPackage = false, packageVersion } = {},
) {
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
  const runtimeManifestPath = path.join(
    rootDir,
    'packages',
    'serve',
    'src',
    'managed-runtime-manifest.json',
  );
  let managedRuntimeVersion = rootPackageJson.version;
  let managedRuntimeServerSha256;
  if (fs.existsSync(runtimeManifestPath)) {
    const runtimeManifest = JSON.parse(
      fs.readFileSync(runtimeManifestPath, 'utf-8'),
    );
    const rawRuntimeVersion = runtimeManifest?.runtimeVersion;
    if (rawRuntimeVersion !== null && rawRuntimeVersion !== undefined) {
      if (
        typeof rawRuntimeVersion !== 'string' ||
        rawRuntimeVersion.length === 0 ||
        rawRuntimeVersion.length > 128 ||
        semver.valid(rawRuntimeVersion) !== rawRuntimeVersion
      ) {
        throw new Error(
          `Invalid runtimeVersion in ${runtimeManifestPath}: ${String(rawRuntimeVersion)}`,
        );
      }
      managedRuntimeVersion = rawRuntimeVersion;
    }
    const rawServerSha256 = runtimeManifest?.serverSha256;
    if (rawServerSha256 !== null && rawServerSha256 !== undefined) {
      if (
        typeof rawServerSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(rawServerSha256)
      ) {
        throw new Error(
          `Invalid serverSha256 in ${runtimeManifestPath}: ${String(rawServerSha256)}`,
        );
      }
      if (managedRuntimeVersion !== rawRuntimeVersion) {
        throw new Error(
          `serverSha256 in ${runtimeManifestPath} requires runtimeVersion`,
        );
      }
      managedRuntimeServerSha256 = rawServerSha256;
    }
  }

  const distPackageJson = {
    name: rootPackageJson.name,
    version: rootPackageJson.version,
    managedRuntimeAdoption: 1,
    managedRuntimeVersion,
    ...(managedRuntimeServerSha256 ? { managedRuntimeServerSha256 } : {}),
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
      'managed-workspace-github-identity.mjs',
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
      'worker-gateway',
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

  if (nextPackage) {
    const resolvedNextVersion =
      packageVersion ||
      process.env.QWEN_NEXT_VERSION ||
      rootPackageJson.version;
    if (semver.valid(resolvedNextVersion) !== resolvedNextVersion) {
      throw new Error(
        `Invalid next package version "${resolvedNextVersion}"; expected a canonical semver string`,
      );
    }
    distPackageJson.version = resolvedNextVersion;
    distPackageJson.description =
      'Qwen Code Next - Dual-engine CLI (1.x default with --engine=legacy fallback)';
    distPackageJson.bin = {
      qwen: 'cli-entry.js',
      'qwen-next': 'cli-entry.js',
    };
    distPackageJson.files.push(
      'qwen-next.js',
      'codemode-worker.mjs',
      'pdf-process.mjs',
      'builtin',
      'pdfium',
    );
    if (fs.existsSync(path.join(distDir, 'native-modifiers'))) {
      distPackageJson.files.push('native-modifiers');
    }
    distPackageJson.optionalDependencies['@silvia-odwyer/photon-node'] =
      resolveHarnessOptionalDependencyVersion(
        rootDir,
        path.join('packages', 'harness', 'core'),
        '@silvia-odwyer/photon-node',
      );
    distPackageJson.optionalDependencies['@crosscopy/clipboard'] =
      resolveHarnessOptionalDependencyVersion(
        rootDir,
        path.join('packages', 'harness', 'cli'),
        '@crosscopy/clipboard',
      );
    distPackageJson.optionalDependencies['keytar'] =
      resolveHarnessOptionalDependencyVersion(
        rootDir,
        path.join('packages', 'harness', 'core'),
        'keytar',
      );
  }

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
  // Only clean orphaned .tmp-* files left by killed processes.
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

function withNativeStageLock(rootDir, fn) {
  const lockRoot = nativeStageLockRoot(rootDir);
  fs.mkdirSync(lockRoot, { recursive: true });
  const canonicalLockRoot = fs.realpathSync(lockRoot);
  const { port1, port2 } = new MessageChannel();
  // signal[0]: 0 = pending, 1 = worker posted acquire reply on port2
  // signal[1]: 0 = worker still active, 1 = worker released and exited
  const signal = new Int32Array(new SharedArrayBuffer(8));
  const workerEnv = { ...process.env };
  delete workerEnv.NODE_OPTIONS;
  const worker = new Worker(NATIVE_LOCK_WORKER_SCRIPT, {
    eval: true,
    execArgv: [],
    env: workerEnv,
    workerData: {
      lockRoot: canonicalLockRoot,
      timeoutMs: NATIVE_LOCK_TIMEOUT_MS,
      port: port2,
      signal,
    },
    transferList: [port2],
  });
  worker.on('error', () => {});

  let mySeq = null;
  let listenPath = null;
  const hardDeadline = Date.now() + NATIVE_LOCK_TIMEOUT_MS + 5_000;

  try {
    while (Atomics.load(signal, 0) === 0) {
      if (Atomics.load(signal, 1) !== 0) {
        break;
      }
      if (Date.now() >= hardDeadline) {
        throw new Error(
          `Timed out waiting for native package staging lock in ${canonicalLockRoot}`,
        );
      }
      Atomics.wait(signal, 0, 0, NATIVE_LOCK_POLL_MS);
    }

    const received = receiveMessageOnPort(port1)?.message;
    if (!received || !received.ok) {
      throw new Error(
        received?.error ??
          `Native package staging lock worker exited unexpectedly in ${canonicalLockRoot}`,
      );
    }

    mySeq = received.seq;
    listenPath = received.listenPath;
    const myDonePath = path.join(
      canonicalLockRoot,
      `${formatTicketSeq(mySeq)}.done`,
    );
    const assertLockHeld = (stage) => {
      if (Atomics.load(signal, 1) !== 0) {
        throw new Error(
          `Native package staging lock worker exited before ${stage}`,
        );
      }
      if (fs.existsSync(myDonePath)) {
        throw new Error(
          `Native package staging lock lost before ${stage} (ticket ${mySeq} was retired)`,
        );
      }
      if (process.platform !== 'win32' && !fs.existsSync(listenPath)) {
        throw new Error(
          `Native package staging lock lost before ${stage} (socket ${listenPath} removed)`,
        );
      }
    };

    return fn({ mySeq, lockRoot: canonicalLockRoot, assertLockHeld });
  } finally {
    if (mySeq !== null) {
      markTicketDone(canonicalLockRoot, mySeq);
    }
    try {
      port1.postMessage('release');
    } catch {
      // Port already closed.
    }
    const releaseDeadline = Date.now() + 1_000;
    while (Atomics.load(signal, 1) === 0 && Date.now() < releaseDeadline) {
      Atomics.wait(signal, 1, 0, 10);
    }
    try {
      port1.close();
    } catch {
      // Already closed.
    }
    if (Atomics.load(signal, 1) === 0) {
      void worker.terminate();
      if (process.platform !== 'win32' && listenPath) {
        try {
          if (fs.lstatSync(listenPath).isSocket()) {
            fs.unlinkSync(listenPath);
          }
        } catch {
          // Best-effort cleanup only.
        }
      }
    }
    worker.unref();
    pruneStaleTicketTemps(canonicalLockRoot);
  }
}

function recoverInterruptedNativeSwap(rootDir, nativeOutDir, lockRoot, mySeq) {
  const backupDir = path.join(rootDir, '.dist-native-backup');
  if (!fs.existsSync(nativeOutDir) && fs.existsSync(backupDir)) {
    fs.renameSync(backupDir, nativeOutDir);
  } else if (fs.existsSync(nativeOutDir) && fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
  // Only remove staging directories proven to belong to an earlier, retired
  // ticket (or legacy unnumbered crash leftovers). Never delete a staging
  // directory whose ticket sequence is >= mySeq or not yet marked .done.
  for (const entry of fs.readdirSync(rootDir)) {
    if (!entry.startsWith('.dist-native-staging-')) continue;
    const match = NATIVE_STAGING_TICKET_RE.exec(entry);
    if (match) {
      const entrySeq = Number(match[1]);
      if (
        entrySeq >= mySeq ||
        !fs.existsSync(path.join(lockRoot, `${formatTicketSeq(entrySeq)}.done`))
      ) {
        continue;
      }
    }
    fs.rmSync(path.join(rootDir, entry), { recursive: true, force: true });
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

  withNativeStageLock(rootDir, ({ mySeq, lockRoot, assertLockHeld }) => {
    assertLockHeld('recovery');
    recoverInterruptedNativeSwap(rootDir, nativeOutDir, lockRoot, mySeq);

    const stagingDir = fs.mkdtempSync(
      path.join(rootDir, `.dist-native-staging-${formatTicketSeq(mySeq)}-`),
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

        // OpenTUI resolves the library and every parser asset under one root.
        const renderer = `@opentui/core-${spec.id}`;
        const library = NPM_OPENTUI_NATIVE_ASSETS[renderer];
        if (library) {
          for (const key of [
            ...OPENTUI_COMMON_ASSETS,
            `${renderer}/${library}`,
          ]) {
            const file = path.join('opentui-assets', key);
            const dest = path.join(pkgDir, file);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(path.join(distDir, file), dest);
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
          files: [
            'vendor',
            ...(library ? ['opentui-assets'] : []),
            'LICENSE',
            'README.md',
          ],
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

// Host-runtime builds (used by the desktop app and managed runtime) keep
// cross-platform vendor binaries inside dist/vendor, leaving less headroom
// under the 180 MiB host-runtime cap. Drop .br companions and keep .gz + raw
// files so every client (localhost and plain-HTTP LAN) still receives
// precompressed assets while freeing ~7.4 MiB.
function pruneHostRuntimeWebShellBrotli(distDir) {
  const webShellDir = path.join(distDir, 'web-shell');
  if (!fs.existsSync(webShellDir)) return;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.br')) {
        fs.rmSync(fullPath, { force: true });
      }
    }
  };
  walk(webShellDir);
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
