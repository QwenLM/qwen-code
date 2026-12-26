#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const repoRoot = path.resolve(packageDir, '../..');
const sourceRoot = process.env.QWEN_CODE_ROOT
  ? path.resolve(process.env.QWEN_CODE_ROOT)
  : repoRoot;
const runtimeDir = path.join(packageDir, 'runtime');
const finalPackageRoot = path.join(runtimeDir, 'qwen-code');
const refreshChecksums = process.argv.indexOf('--refresh-checksums');
if (refreshChecksums !== -1) {
  const root = process.argv[refreshChecksums + 1]
    ? path.resolve(process.argv[refreshChecksums + 1])
    : finalPackageRoot;
  writeChecksums(root);
  console.log(`Refreshed desktop runtime checksums at ${root}`);
  process.exit(0);
}
// First act on disk: repair a runtime stranded by an interrupted
// replaceRuntime(). Recovery needs neither cache nor network, so it runs
// before anything else — including the refusals below, which would
// otherwise keep a misconfigured offline run from ever recovering.
fs.mkdirSync(runtimeDir, { recursive: true });
recoverInterruptedRuntime();
// Offline, the cached checksum list is the only authority left, so the
// cache must be named explicitly before any staging work: the build stage
// first of all — the predictable tmp default must not be trusted silently,
// and a sandboxed build must not pay for work the gate is about to refuse.
if (
  process.env.QWEN_DESKTOP_OFFLINE === '1' &&
  !process.env.QWEN_DESKTOP_NODE_CACHE_DIR
) {
  throw new Error(
    'QWEN_DESKTOP_OFFLINE=1 trusts the cache as downloaded, so the cache ' +
      'must be named explicitly: set QWEN_DESKTOP_NODE_CACHE_DIR to a ' +
      `prepared cache instead of falling back to ${path.join(
        os.tmpdir(),
        'qwen-desktop-node-cache',
      )}.`,
  );
}
// sourceRoot is this repository unless QWEN_CODE_ROOT points at another
// checkout, which may predate the x64 session-scan helpers (0.30.8 declares
// ripgrep only there). Let the selected checkout's own matrix decide which
// tools it must ship; isolated fixtures without that module fall back to the
// table above.
const releaseMatrixPath = path.join(
  sourceRoot,
  'scripts',
  'release-packages.mjs',
);
// Presence is tracked separately from a successful import: a matrix that exists
// but cannot be loaded is broken data, not an absent one.
const releaseMatrixPresent = fs.existsSync(releaseMatrixPath);
const sourceReleaseModule = releaseMatrixPresent
  ? await import(pathToFileURL(releaseMatrixPath).href).catch(() => null)
  : null;
const qwenCodeVersion = JSON.parse(
  fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'),
).version;
const desktopVersion = JSON.parse(
  fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'),
).version;

const target = desktopTarget();
const skipBuild = process.env.QWEN_DESKTOP_SKIP_BUILD === '1';

// Desktop target -> the @lydell/node-pty prebuild package carrying that
// platform's native addon. desktopTarget() already speaks the wrapper's own
// `${process.platform}-${process.arch}` dialect, so do not borrow
// scripts/create-standalone-package.js's TARGET_PREBUILD_DIR here: it keys
// Windows as 'win-x64' and would resolve '@lydell/node-pty-undefined' for this
// script's 'win32-x64'.
const NODE_PTY_PREBUILD_PACKAGE = new Map([
  ['darwin-arm64', '@lydell/node-pty-darwin-arm64'],
  ['darwin-x64', '@lydell/node-pty-darwin-x64'],
  ['linux-arm64', '@lydell/node-pty-linux-arm64'],
  ['linux-x64', '@lydell/node-pty-linux-x64'],
  ['win32-x64', '@lydell/node-pty-win32-x64'],
]);

// The offline PTY-tarball gate (the cache-dir requirement is checked at the
// top of the file). Runs before the build stage — a sandboxed build must not
// pay for a build the gate is about to refuse — and again in stageNodePty
// right before npm install: the build takes minutes, and the tarballs live
// on a disk that can change underneath it, so a vanished entry is still
// named by its index instead of failing inside npm with a raw ENOENT. Same
// checks and messages the staging used to run after npm. The missing-pin
// degrade is left to stageNodePty: without a full pin pair there is nothing
// to validate a list against.
function assertOfflinePtyTarballs(target) {
  const gatePrebuild = NODE_PTY_PREBUILD_PACKAGE.get(target);
  const gateNames = ['@lydell/node-pty', gatePrebuild];
  const gateSpecs = nodePtyPackageSpecs(gateNames);
  if (!gateSpecs.missing) {
    const gateTarballs = (process.env.QWEN_DESKTOP_PTY_TARBALLS ?? '')
      .split(path.delimiter)
      .filter(Boolean);
    if (gateTarballs.length !== gateSpecs.specs.length) {
      throw new Error(
        `QWEN_DESKTOP_OFFLINE=1 requires ${gateSpecs.specs.length} PTY tarballs in ` +
          `QWEN_DESKTOP_PTY_TARBALLS, got ${gateTarballs.length}: ` +
          `${process.env.QWEN_DESKTOP_PTY_TARBALLS ?? ''}`,
      );
    }
    // Same count, wrong version would still install and only crash later
    // with a raw ENOENT when the addon scan finds nothing — compare the
    // tarballs against the flatpak-node-generator dest-filenames the pinned
    // specs imply (registry tarballs carry no scope in their basename; the
    // generator encodes it as @scope__name-version.tgz). The list is a set:
    // its order does not matter. Every entry must be the absolute path of an
    // existing file, so npm gets operands it cannot mistake for options and
    // a missing file is named here instead of failing inside npm.
    const expected = gateSpecs.specs.map((spec) => {
      const at = spec.lastIndexOf('@');
      const name = spec.slice(0, at);
      const version = spec.slice(at + 1);
      const slash = name.indexOf('/');
      const base = slash === -1 ? name : name.slice(slash + 1);
      const scope = slash === -1 ? null : name.slice(0, slash);
      return scope
        ? `@${scope.slice(1)}__${base}-${version}.tgz`
        : `${base}-${version}.tgz`;
    });
    const actual = gateTarballs.map((tarball) => path.basename(tarball));
    const sortedExpected = [...expected].sort();
    const sortedActual = [...actual].sort();
    if (
      sortedActual.length !== sortedExpected.length ||
      sortedActual.some((name, index) => name !== sortedExpected[index])
    ) {
      // Blame the first entry the pins do not name, wherever it sits in the
      // list: an index-wise comparison would point at a correct entry that
      // merely has another position.
      const culprit = actual.findIndex((name) => !expected.includes(name));
      throw new Error(
        `QWEN_DESKTOP_PTY_TARBALLS${culprit === -1 ? '' : `[${culprit}]`} ` +
          `holds ${actual.join(', ') || 'nothing'}, but it expects ` +
          `${sortedExpected.join(', ')} (in any order).`,
      );
    }
    for (const [i, tarball] of gateTarballs.entries()) {
      if (!path.isAbsolute(tarball)) {
        throw new Error(
          `QWEN_DESKTOP_PTY_TARBALLS[${i}] must be the absolute path of a ` +
            `staged tarball, got ${tarball}.`,
        );
      }
      // A directory or a dangling entry named like a tarball exists as far as
      // existsSync is concerned; only a regular, readable file can be
      // installed, and npm would say so only after the build stage has been
      // paid for.
      let tarballStat;
      try {
        tarballStat = fs.statSync(tarball);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          // Not "missing": an entry whose metadata cannot be read (a parent
          // directory without search permission, a symbolic link loop …) is
          // a different failure and keeps its own cause.
          throw new Error(
            `QWEN_DESKTOP_PTY_TARBALLS[${i}] cannot be inspected: ` +
              `${tarball} (${error.code}).`,
          );
        }
        throw new Error(
          `QWEN_DESKTOP_PTY_TARBALLS[${i}] points at a missing file: ` +
            `${tarball}.`,
        );
      }
      if (!tarballStat.isFile()) {
        throw new Error(
          `QWEN_DESKTOP_PTY_TARBALLS[${i}] does not point at a regular ` +
            `file: ${tarball}.`,
        );
      }
      try {
        fs.accessSync(tarball, fs.constants.R_OK);
      } catch (error) {
        throw new Error(
          `QWEN_DESKTOP_PTY_TARBALLS[${i}] is not readable: ` +
            `${tarball} (${error.code}).`,
        );
      }
    }
  }
}

if (process.env.QWEN_DESKTOP_OFFLINE === '1') {
  assertOfflinePtyTarballs(target);
  // The offline gate's third half: the running Node must match .nvmrc, and
  // the named cache must actually serve it — checksum list, archive, and an
  // archive that matches its listed checksum — before the build stage pays
  // for npm. These are the same preconditions the Node stage re-checks at
  // its point of use, because a build takes minutes and the cache lives on
  // a disk that can change underneath it. .nvmrc comes first: the cache is
  // keyed by the running Node's version, so a wrong Node would otherwise be
  // misreported as a missing cache.
  assertNodeMatchesNvmrc();
  assertOfflineNodeCache(target);
}

// Self-contained target table matching scripts/release-packages.mjs so this
// script remains runnable when copied into isolated test fixtures.
const VENDOR_TARGET_SPECS = new Map([
  [
    'darwin-arm64',
    {
      os: 'darwin',
      vendorDir: 'arm64-darwin',
      requiredTools: ['ripgrep', 'session-scan'],
    },
  ],
  [
    'darwin-x64',
    {
      os: 'darwin',
      vendorDir: 'x64-darwin',
      requiredTools: ['ripgrep', 'session-scan'],
    },
  ],
  [
    'linux-arm64',
    {
      os: 'linux',
      vendorDir: 'arm64-linux',
      requiredTools: ['ripgrep', 'session-scan', 'landlock-run'],
    },
  ],
  [
    'linux-x64',
    {
      os: 'linux',
      vendorDir: 'x64-linux',
      requiredTools: ['ripgrep', 'session-scan', 'landlock-run'],
    },
  ],
  [
    'win32-x64',
    {
      os: 'win32',
      vendorDir: 'x64-win32',
      requiredTools: ['ripgrep', 'session-scan'],
    },
  ],
]);

const LATE_SESSION_SCAN_TARGETS = new Set(['darwin-x64', 'win32-x64']);

const VENDOR_TOOLS = [
  {
    tool: 'ripgrep',
    binaryName: (osName) => (osName === 'win32' ? 'rg.exe' : 'rg'),
    extraFiles: ['COPYING'],
  },
  {
    tool: 'session-scan',
    binaryName: (osName) =>
      osName === 'win32' ? 'qwen-session-scan.exe' : 'qwen-session-scan',
    extraFiles: [],
  },
  {
    tool: 'landlock-run',
    binaryName: () => 'qwen-landlock-run',
    extraFiles: [],
  },
];

const npm = process.env.npm_execpath;
if (!npm) throw new Error('npm_execpath is unavailable. Run through npm.');

if (!skipBuild) {
  execFileSync(process.execPath, [npm, 'run', 'build', '--', '--cli-only'], {
    cwd: sourceRoot,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, [npm, 'run', 'bundle'], {
    cwd: sourceRoot,
    stdio: 'inherit',
  });
  execFileSync(
    process.execPath,
    [npm, 'run', 'prepare:package', '--', '--host-runtime'],
    {
      cwd: sourceRoot,
      stdio: 'inherit',
    },
  );
}

const distDir = path.join(sourceRoot, 'dist');
for (const required of [
  'cli.js',
  'cli-entry.js',
  'web-shell/index.html',
  'web-shell/assets',
  'generated-ui/main.js',
  'generated-ui/app.html',
  'generated-ui/skills/generated-ui/SKILL.md',
  'generated-ui/THIRD_PARTY_NOTICES.txt',
]) {
  const candidate = path.join(distDir, required);
  if (!fs.existsSync(candidate)) {
    throw new Error(`Missing bundled runtime asset: ${candidate}`);
  }
}

// Staging starts only after every pre-build validation has passed: a
// refused run (bad target, refused offline gate) must not even leave an
// empty .prepare-* directory behind. recoverInterruptedRuntime() sweeps
// stale staging on the next run, but a refusal that repeats on every run
// would keep exactly one such remnant in runtimeDir forever.
const stagingRoot = fs.mkdtempSync(path.join(runtimeDir, '.prepare-'));
const packageRoot = path.join(stagingRoot, 'qwen-code');
const libDir = path.join(packageRoot, 'lib');
const nodeDir = path.join(packageRoot, 'node');
const binDir = path.join(packageRoot, 'bin');

try {
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, '.gitkeep'), '');
  fs.mkdirSync(binDir, { recursive: true });
  copyDirectory(distDir, libDir);
  // --skip-build can reuse an npm-prepared dist with all POSIX architectures.
  // Desktop dependency scans must only encounter the selected target's library.
  const opentuiScope = path.join(libDir, 'opentui-assets', '@opentui');
  const nativePackage = `core-${target}`;
  if (fs.existsSync(opentuiScope)) {
    for (const entry of fs.readdirSync(opentuiScope)) {
      if (entry.startsWith('core-') && entry !== nativePackage) {
        fs.rmSync(path.join(opentuiScope, entry), {
          recursive: true,
          force: true,
        });
      }
    }
  }
  stageNodePty(target);
  stageTargetVendorBinaries(sourceRoot, libDir, target);
  await installNodeRuntime(nodeDir, target);
  writeLaunchers(target);
  copyRequiredFile(
    path.join(sourceRoot, 'LICENSE'),
    path.join(packageRoot, 'LICENSE'),
  );
  copyRequiredFile(
    path.join(packageDir, 'NOTICE'),
    path.join(packageRoot, 'NOTICE'),
  );
  const nodeLicense = path.join(nodeDir, 'LICENSE');
  if (!fs.existsSync(nodeLicense)) {
    throw new Error(`Bundled Node.js license is missing: ${nodeLicense}`);
  }
  fs.writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    `${JSON.stringify(
      {
        name: '@qwen-code/qwen-code',
        desktopVersion,
        qwenCodeVersion,
        qwenCodeCommit: process.env.QWEN_CODE_COMMIT || gitCommit(sourceRoot),
        target,
        node: `v${process.versions.node}`,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  writeChecksums();
  replaceRuntime();
} finally {
  fs.rmSync(stagingRoot, { recursive: true, force: true });
}
console.log(
  `Prepared desktop runtime at ${path.relative(repoRoot, finalPackageRoot)}`,
);

// Where the Node stage expects its cache: this Node's own version (whoever
// looks here has already matched it against .nvmrc), named per
// nodeArchiveName for the target. Shared by the offline gate and the Node
// stage so both talk about the same paths, and so the list-matching rule
// below has exactly one definition.
function nodeCacheExpectations(desktopTarget) {
  const nodeVersion = process.versions.node;
  const archiveName = nodeArchiveName(nodeVersion, desktopTarget);
  const cacheRoot = process.env.QWEN_DESKTOP_NODE_CACHE_DIR
    ? path.resolve(process.env.QWEN_DESKTOP_NODE_CACHE_DIR)
    : path.join(os.tmpdir(), 'qwen-desktop-node-cache');
  const cacheDir = path.join(cacheRoot, `v${nodeVersion}`);
  return {
    archiveName,
    cacheDir,
    cachedArchivePath: path.join(cacheDir, archiveName),
    cachedChecksumsPath: path.join(cacheDir, 'SHASUMS256.txt'),
  };
}

// SHASUMS256.txt lists each archive as a line's whitespace-separated second
// token and names its hash first.
function listedChecksum(checksums, archiveName) {
  return checksums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find(([, fileName]) => fileName === archiveName)?.[0];
}

function checksumsListArchive(checksums, archiveName) {
  return listedChecksum(checksums, archiveName) !== undefined;
}

// Shared message builders: the offline gate refuses with the exact words
// the Node stage would have used, so a cache broken before the build and
// one broken after it read the same.
function missingOfflineChecksumsError(cachedChecksumsPath) {
  return (
    `QWEN_DESKTOP_OFFLINE=1 and ${cachedChecksumsPath} is missing. ` +
    'Populate the cache with a networked run (or point ' +
    'QWEN_DESKTOP_NODE_CACHE_DIR at a prepared cache) before ' +
    'building offline.'
  );
}

function foreignOfflineListError(archiveName, cacheDir) {
  return (
    `SHASUMS256.txt does not list ${archiveName}; ` +
    `the checksum list in ${cacheDir} belongs to another archive. ` +
    `Replace the checksum list in ${cacheDir} (a networked run writes ` +
    'it back) or point QWEN_DESKTOP_NODE_CACHE_DIR at a valid cache.'
  );
}

function missingOfflineArchiveError(archiveName, cacheDir) {
  return (
    `QWEN_DESKTOP_OFFLINE=1 and ${archiveName} is missing from ` +
    `${cacheDir}. Populate the cache with a networked run (or point ` +
    'QWEN_DESKTOP_NODE_CACHE_DIR at a prepared cache) before building ' +
    'offline.'
  );
}

function corruptOfflineArchiveError(archiveName, cacheDir) {
  return (
    `QWEN_DESKTOP_OFFLINE=1 and the cached ${archiveName} in ` +
    `${cacheDir} failed checksum validation (it was kept: offline ` +
    'builds delete nothing, because the checksum list may be the ' +
    'faulty side). Re-populate the cache with a networked run (or ' +
    'point QWEN_DESKTOP_NODE_CACHE_DIR at a valid cache) before ' +
    'building offline.'
  );
}

// The Node stage needs a Node matching .nvmrc's major. Both the offline gate
// and installNodeRuntime settle this before they look at the cache, which is
// keyed by the running Node's version: a wrong Node must not be misreported
// as a missing cache.
function assertNodeMatchesNvmrc() {
  const nvmrc = fs.readFileSync(path.join(repoRoot, '.nvmrc'), 'utf8').trim();
  const nodeVersion = process.versions.node;
  if (!nodeVersion.startsWith(`${nvmrc}.`)) {
    throw new Error(
      `Node ${nodeVersion} does not match .nvmrc major version ${nvmrc}. ` +
        'Run the correct Node or update .nvmrc.',
    );
  }
}

// "Missing" means ENOENT — nothing else. Every other stat failure on a cache
// entry (a directory the build user cannot traverse, a path through a regular
// file, a link loop) is reported with its cause: the instruction to
// repopulate the cache would send the user after a cache that may be present
// and correct.
function uninspectableCacheEntryError(entryPath, cause) {
  return (
    `QWEN_DESKTOP_OFFLINE=1 and the cache entry ${entryPath} cannot be ` +
    `inspected: ${cause}. Make it readable to this user (or point ` +
    'QWEN_DESKTOP_NODE_CACHE_DIR at a readable cache) before building ' +
    'offline.'
  );
}

// Present is not the same as usable: a directory, a FIFO or a file this user
// cannot read passes a bare stat and then fails inside readFileSync with a
// raw EISDIR/EACCES — a FIFO blocks the gate. Regular and readable, as the
// PTY-tarball gate requires of its entries.
function offlineCacheEntryIsMissing(entryPath) {
  let entryStat;
  try {
    entryStat = fs.statSync(entryPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return true;
    }
    throw new Error(uninspectableCacheEntryError(entryPath, error.code));
  }
  if (!entryStat.isFile()) {
    throw new Error(
      uninspectableCacheEntryError(entryPath, 'not a regular file'),
    );
  }
  try {
    fs.accessSync(entryPath, fs.constants.R_OK);
  } catch (error) {
    throw new Error(uninspectableCacheEntryError(entryPath, error.code));
  }
  return false;
}

// The offline cache preconditions of the Node stage. The gate runs this
// before the build stage (a sandboxed build must not pay for npm when the
// cache cannot serve it); installNodeRuntime runs it again at its point of
// use, because a build takes minutes and the cache may change in between.
// The gate validates the archive's content too — a corrupt archive is
// refused before the build, not after it — and offline nothing is deleted:
// the list may be the faulty side, and the archive could not be replaced
// anyway. The Node stage leaves the content to copyValidCachedArchive, which
// validates the copy it makes and keeps a mismatching archive.
function assertOfflineNodeCache(desktopTarget, { verifyContent = true } = {}) {
  const { archiveName, cacheDir, cachedArchivePath, cachedChecksumsPath } =
    nodeCacheExpectations(desktopTarget);
  if (offlineCacheEntryIsMissing(cachedChecksumsPath)) {
    throw new Error(missingOfflineChecksumsError(cachedChecksumsPath));
  }
  const checksums = fs.readFileSync(cachedChecksumsPath, 'utf8');
  if (!checksumsListArchive(checksums, archiveName)) {
    throw new Error(foreignOfflineListError(archiveName, cacheDir));
  }
  if (offlineCacheEntryIsMissing(cachedArchivePath)) {
    throw new Error(missingOfflineArchiveError(archiveName, cacheDir));
  }
  // An unreadable archive is not a checksum mismatch: the read error
  // surfaces as its own cause.
  if (
    verifyContent &&
    crypto
      .createHash('sha256')
      .update(fs.readFileSync(cachedArchivePath))
      .digest('hex') !== listedChecksum(checksums, archiveName)
  ) {
    throw new Error(corruptOfflineArchiveError(archiveName, cacheDir));
  }
}

async function installNodeRuntime(destination, desktopTarget) {
  assertNodeMatchesNvmrc();
  const nodeVersion = process.versions.node;
  const { archiveName, cacheDir, cachedArchivePath, cachedChecksumsPath } =
    nodeCacheExpectations(desktopTarget);
  const downloadRoot = `https://nodejs.org/dist/v${nodeVersion}`;
  // Sandboxed builds (flatpak-builder et al.) have no network access, yet the
  // checksum list is always re-fetched from nodejs.org. With
  // QWEN_DESKTOP_OFFLINE=1 the cached SHASUMS256.txt is reused instead, and a
  // missing archive fails with instructions rather than downloading. Released
  // Node distributions are immutable, so a cached checksum list stays
  // authoritative. Without the flag the network fetch sequence and results
  // are unchanged: the checksum list is re-fetched and the archive downloads
  // on miss. Five deliberate, documented differences: a networked run keeps
  // the cached checksum list until the fresh fetch has succeeded (a failed
  // fetch must not cost the offline build its list), it persists the freshly
  // fetched list into the cache — on a cache hit too, replacing a stale
  // list — to prepare the machine for later offline builds, a checksum
  // list that does not name this archive aborts before the download instead
  // of failing afterwards and deleting the cached archive, and a cached
  // archive that cannot be copied into the staging directory, or read there
  // for its validation, aborts with its own cause instead of being deleted
  // and downloaded again — neither failure is a verdict on the archive.
  const offlineMode = process.env.QWEN_DESKTOP_OFFLINE === '1';
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-desktop-node-'),
  );
  try {
    const checksumsPath = path.join(temporaryRoot, 'SHASUMS256.txt');
    const archivePath = path.join(temporaryRoot, archiveName);
    let checksums;
    if (offlineMode) {
      // The offline gate already refused an unusable cache before the build
      // stage; this re-check catches a cache that changed in between — the
      // preconditions only. The archive's content is validated where the
      // copy is made (copyValidCachedArchive), because that is where the
      // offline non-deletion contract lives.
      assertOfflineNodeCache(desktopTarget, { verifyContent: false });
      checksums = fs.readFileSync(cachedChecksumsPath, 'utf8');
    } else {
      await download(`${downloadRoot}/SHASUMS256.txt`, checksumsPath);
      checksums = fs.readFileSync(checksumsPath, 'utf8');
    }
    // A checksum list that does not name this archive would make
    // copyValidCachedArchive delete a perfectly good archive (its catch
    // cannot tell a corrupt archive from a mismatched list). Decide that
    // here, once, before the call, and name the real culprit instead:
    // verifyChecksum only receives the hash this list names. Offline the
    // gate already refused this case before the build; the words stay
    // identical.
    const expectedChecksum = listedChecksum(checksums, archiveName);
    if (expectedChecksum === undefined) {
      throw new Error(
        offlineMode
          ? foreignOfflineListError(archiveName, cacheDir)
          : `SHASUMS256.txt does not list ${archiveName}; ` +
            'the freshly fetched checksum list belongs to another archive. ' +
            'The freshly fetched list and the archive source disagree; ' +
            (fs.existsSync(cachedArchivePath)
              ? 'the cached archive was kept'
              : 'no cached archive exists') +
            '. Verify the archiveName/downloadRoot pair for this Node version.',
      );
    }
    const cacheState = copyValidCachedArchive(
      cachedArchivePath,
      archivePath,
      archiveName,
      expectedChecksum,
      { keepOnMismatch: offlineMode },
    );
    if (cacheState === 'ok') {
      console.log(`Using cached Node.js runtime ${archiveName}`);
      // A cache-hit path skips the persist block below, so a networked run
      // whose only job is "populate the cache" would leave the checksum list
      // missing or stale when the archive was already cached — write the
      // freshly fetched list here too.
      if (!offlineMode) {
        persistIntoCache(cacheDir, checksumsPath, cachedChecksumsPath);
      }
    } else if (offlineMode) {
      // copyValidCachedArchive's own verdict decides: 'invalid-kept' means an
      // archive was there and failed validation (offline keeps it), every
      // other state means none was there. A second existence check at this
      // point could disagree with it — an archive that vanished in between
      // would then be reported as kept.
      if (cacheState === 'invalid-kept') {
        throw new Error(corruptOfflineArchiveError(archiveName, cacheDir));
      }
      throw new Error(missingOfflineArchiveError(archiveName, cacheDir));
    } else {
      await download(`${downloadRoot}/${archiveName}`, archivePath);
      verifyChecksum(archivePath, archiveName, expectedChecksum);
      persistIntoCache(cacheDir, archivePath, cachedArchivePath);
      persistIntoCache(cacheDir, checksumsPath, cachedChecksumsPath);
    }
    extractNodeArchive(archivePath, temporaryRoot);
    const extractedRoot = path.join(
      temporaryRoot,
      archiveName.replace(/\.(tar\.gz|tar\.xz|zip)$/, ''),
    );
    if (!fs.existsSync(extractedRoot)) {
      throw new Error(`Extracted Node runtime is missing: ${extractedRoot}`);
    }
    copyDirectory(extractedRoot, destination);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

// Refreshing the cache is never allowed to break a build that already holds
// what it needs: a read-only prepared cache (EROFS/EACCES) stays usable, it
// just cannot be updated. Files go in by copy-and-rename, so a reader never
// sees a half-written archive or checksum list.
function persistIntoCache(cacheDir, source, destination) {
  const temporaryPath = `${destination}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.copyFileSync(source, temporaryPath);
    fs.renameSync(temporaryPath, destination);
  } catch (error) {
    console.warn(
      `Could not refresh the runtime cache at ${destination} ` +
        `(${error.code ?? error.message}); continuing with the cache as it is.`,
    );
  } finally {
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch {
      // Nothing could be written here in the first place.
    }
  }
}

// Copies the cached archive into the staging directory and validates it
// there. A networked run removes an archive that failed validation, since it
// is about to download a fresh one; offline nothing is deleted, because the
// checksum list may be the faulty side and the archive could not be
// replaced. A copy failure (full disk, I/O error) leaves the cached archive
// alone and surfaces its own cause; a read-only cache keeps the bad file and
// says so instead of masking the real problem behind a raw EPERM. A read
// error while validating the staged copy is treated the same way: it is no
// verdict on the archive, so only a real mismatch reaches the removal path.
function copyValidCachedArchive(
  cachedArchivePath,
  archivePath,
  archiveName,
  expectedChecksum,
  { keepOnMismatch = false } = {},
) {
  if (!fs.existsSync(cachedArchivePath)) return 'missing';
  try {
    fs.copyFileSync(cachedArchivePath, archivePath);
  } catch (error) {
    throw new Error(
      `Could not copy the cached ${archiveName} into the staging directory: ` +
        error.message,
    );
  }
  try {
    verifyChecksum(archivePath, archiveName, expectedChecksum);
    return 'ok';
  } catch (error) {
    fs.rmSync(archivePath, { force: true });
    if (!error.checksumMismatch) {
      throw new Error(
        `Could not read the staged copy of the cached ${archiveName} for ` +
          `checksum validation: ${error.code ?? error.message}; the ` +
          'cached archive was kept.',
      );
    }
    if (keepOnMismatch) return 'invalid-kept';
    try {
      fs.rmSync(cachedArchivePath, { force: true });
      return 'invalid-removed';
    } catch (error) {
      console.warn(
        `The cached ${archiveName} failed checksum validation and could not ` +
          `be removed (${error.code ?? error.message}); delete it manually.`,
      );
      return 'invalid-kept';
    }
  }
}

// The bundled CLI resolves its PTY backend with `await
// import('@lydell/node-pty')` (packages/core/src/utils/getPty.ts), so Node
// walks up from lib/cli-entry.js and lib/node_modules is the first candidate.
// Without it every Web Terminal spawn collapses to "PTY not available"
// (#11872).
//
// The two packages are installed for the TARGET rather than read from the
// host's node_modules: npm skips optionalDependencies whose os/cpu do not
// match the machine doing the install, and the release matrix cross-builds —
// the x86_64-apple-darwin leg runs on an arm64 macos-15 runner, where
// `@lydell/node-pty-darwin-x64` (os darwin, cpu x64) is never installed, so a
// host read shipped the Intel Desktop build without its addon.
// scripts/build-standalone-release.js::stageNativeModules installs the same
// pinned specs into a throwaway prefix for the standalone archives.
function stageNodePty(desktopTarget) {
  const prebuildPackage = NODE_PTY_PREBUILD_PACKAGE.get(desktopTarget);
  const packageNames = ['@lydell/node-pty', prebuildPackage];
  const packageSpecResult = nodePtyPackageSpecs(packageNames);
  if (packageSpecResult.missing) {
    // Degrade when the source root leaves either name in the pair unpinned —
    // the wrapper or this target's prebuild. desktopTarget() throws for any
    // target outside the five it allows and NODE_PTY_PREBUILD_PACKAGE maps
    // exactly those five, so prebuildPackage is always a real name: reaching
    // this arm means the source root's optionalDependencies dropped a pin, not
    // that the target is unknown. The warning names the first missing package.
    // Degrading still beats failing — a
    // checkout missing one pin would otherwise trade a missing Web Terminal for
    // no app at all. The release job still refuses to publish such a runtime —
    // smoke-runtime.js's PTY round-trip hard-fails.
    console.warn(
      `[desktop] ${packageSpecResult.missing} is not pinned in ` +
        `${path.join(sourceRoot, 'package.json')}; bundling ${desktopTarget} ` +
        'without PTY support (web terminal will report "PTY not available").',
    );
    return;
  }
  const { specs } = packageSpecResult;
  let installDir;
  // Sandboxed builds cannot reach the registry. Under the offline gate the
  // two pinned tarballs are staged in the build directory (the Flatpak
  // manifest points QWEN_DESKTOP_PTY_TARBALLS at the exact versions the
  // lockfile pins) and installed as local files — same flags, no network
  // access. path.delimiter keeps the variable portable across platforms.
  // The list is validated before the build stage and — because the build
  // takes minutes — once more here, right before the install: this function
  // stages only what that re-check still accepts.
  const offlineTarballs =
    process.env.QWEN_DESKTOP_OFFLINE === '1'
      ? (process.env.QWEN_DESKTOP_PTY_TARBALLS ?? '')
          .split(path.delimiter)
          .filter(Boolean)
      : null;
  if (offlineTarballs) {
    assertOfflinePtyTarballs(desktopTarget);
  }
  try {
    // created after the offline preconditions at the top of the script: a
    // bad QWEN_DESKTOP_PTY_TARBALLS must not leave an empty throwaway
    // directory behind.
    installDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-desktop-node-pty-'),
    );
    // cwd is the empty prefix directory so npm resolves no package.json of its
    // own, and --force is what lets npm fetch a prebuild whose os/cpu do not
    // match this machine.
    execFileSync(
      process.execPath,
      [
        npm,
        'install',
        '--prefix',
        installDir,
        '--package-lock=false',
        '--no-save',
        '--ignore-scripts',
        '--force',
        '--no-audit',
        '--no-fund',
        // --offline stops npm from probing the registry for the wrapper's
        // remaining optionalDependencies (without it every sandboxed build
        // stalls on their fetch timeouts).
        ...(offlineTarballs ? ['--offline'] : []),
        ...(offlineTarballs ?? specs),
      ],
      { cwd: installDir, stdio: 'inherit' },
    );
    const modulesSrc = path.join(installDir, 'node_modules');
    const addonDir = path.join(
      modulesSrc,
      prebuildPackage,
      'prebuilds',
      desktopTarget,
    );
    if (!fs.readdirSync(addonDir).some((entry) => entry.endsWith('.node'))) {
      throw new Error(
        `${prebuildPackage} carries no addon under prebuilds/${desktopTarget}`,
      );
    }
    const modulesDest = path.join(libDir, 'node_modules');
    for (const packageName of packageNames) {
      fs.cpSync(
        path.join(modulesSrc, packageName),
        path.join(modulesDest, packageName),
        {
          recursive: true,
          dereference: true,
          verbatimSymlinks: false,
          // The win32-x64 prebuild ships .pdb debug symbols beside its addon
          // that nothing reads at runtime; the standalone packager drops them
          // too.
          filter: (source) => !source.endsWith('.pdb'),
        },
      );
    }
  } finally {
    // A throwing mkdtempSync above leaves installDir undefined; removing
    // "nothing" must not replace that error with a TypeError.
    if (installDir) fs.rmSync(installDir, { recursive: true, force: true });
  }
}

// The exact versions declared by the checkout the release job installed
// (QWEN_CODE_ROOT). The source's frozen install already verifies these pins
// against its lockfile. Returns null when the source root's
// optionalDependencies is missing one of them; desktopTarget() has already
// rejected every target the map does not cover, so a null here is a dropped
// pin, never an unknown target.
function nodePtyPackageSpecs(packageNames) {
  const rootPackage = JSON.parse(
    fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'),
  );
  const pinned = rootPackage.optionalDependencies ?? {};
  const specs = [];
  for (const packageName of packageNames) {
    const version = pinned[packageName];
    if (!version) return { missing: packageName };
    if (
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
    ) {
      throw new Error(
        `node-pty package version must be exact for ${packageName}`,
      );
    }
    specs.push(`${packageName}@${version}`);
  }
  return { specs };
}

function desktopTarget() {
  const target =
    process.env.QWEN_DESKTOP_TARGET || `${process.platform}-${process.arch}`;
  const aliases = {
    'aarch64-apple-darwin': 'darwin-arm64',
    'x86_64-apple-darwin': 'darwin-x64',
    'aarch64-unknown-linux-gnu': 'linux-arm64',
    'x86_64-unknown-linux-gnu': 'linux-x64',
    'x86_64-pc-windows-msvc': 'win32-x64',
  };
  const resolved = aliases[target] || target;
  if (
    ![
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-x64',
    ].includes(resolved)
  ) {
    throw new Error(`Unsupported desktop target: ${target}`);
  }
  return resolved;
}

function nodeArchiveName(version, desktopTarget) {
  const nodeTarget = desktopTarget === 'win32-x64' ? 'win-x64' : desktopTarget;
  const extension = desktopTarget.startsWith('darwin-')
    ? 'tar.gz'
    : desktopTarget.startsWith('linux-')
      ? 'tar.xz'
      : 'zip';
  return `node-v${version}-${nodeTarget}.${extension}`;
}

async function download(url, destination) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  }
  await pipeline(response.body, fs.createWriteStream(destination));
}

// Compares an archive with the hash its callers took from a checksum list
// that names the archive; the list itself is not consulted again, so the
// list is judged in one place (installNodeRuntime). Only a mismatch is a
// verdict on the archive and carries the mark; a read error thrown on the
// way does not, so no catch mistakes it for one.
function verifyChecksum(archivePath, archiveName, expectedChecksum) {
  const actual = crypto
    .createHash('sha256')
    .update(fs.readFileSync(archivePath))
    .digest('hex');
  if (actual !== expectedChecksum) {
    throw Object.assign(
      new Error(`Node runtime checksum mismatch for ${archiveName}`),
      { checksumMismatch: true },
    );
  }
}

function extractNodeArchive(archivePath, destination) {
  execFileSync('tar', ['-xf', archivePath, '-C', destination]);
}

function writeLaunchers(desktopTarget) {
  if (desktopTarget.startsWith('win32-')) {
    fs.writeFileSync(
      path.join(binDir, 'qwen.cmd'),
      '@echo off\r\nsetlocal\r\nset "ROOT=%~dp0.."\r\n"%ROOT%\\node\\node.exe" "%ROOT%\\lib\\cli-entry.js" %*\r\nexit /b %ERRORLEVEL%\r\n',
    );
    return;
  }
  const launcher =
    '#!/usr/bin/env sh\nset -e\nROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"\nexec "$ROOT/node/bin/node" "$ROOT/lib/cli-entry.js" "$@"\n';
  const launcherPath = path.join(binDir, 'qwen');
  fs.writeFileSync(launcherPath, launcher);
  fs.chmodSync(launcherPath, 0o755);
}

function copyRequiredFile(source, destination) {
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Required desktop runtime file is missing: ${source}`);
  }
  fs.copyFileSync(source, destination);
}

function gitCommit(directory) {
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: directory,
    encoding: 'utf8',
  }).trim();
}

function writeChecksums(root = packageRoot) {
  const checksums = {};
  for (const file of runtimeFiles(root)) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative === 'checksums.json') continue;
    checksums[relative] = crypto
      .createHash('sha256')
      .update(fs.readFileSync(file))
      .digest('hex');
  }
  fs.writeFileSync(
    path.join(root, 'checksums.json'),
    `${JSON.stringify(checksums, null, 2)}\n`,
  );
}

function runtimeFiles(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const absolute = path.join(directory, entry.name);
      return entry.isDirectory() ? runtimeFiles(absolute) : [absolute];
    })
    .sort();
}

function isSplitNativeLayout(root, runtimeTarget) {
  if (fs.existsSync(path.join(root, 'dist-native', runtimeTarget))) {
    return true;
  }
  const distManifestPath = path.join(root, 'dist', 'package.json');
  if (!fs.existsSync(distManifestPath)) {
    return false;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(distManifestPath, 'utf8'));
    return Object.keys(manifest?.optionalDependencies ?? {}).some((name) =>
      name.startsWith('@qwen-code/native-'),
    );
  } catch {
    return false;
  }
}

function stageTargetVendorBinaries(root, runtimeLibDir, runtimeTarget) {
  const spec = VENDOR_TARGET_SPECS.get(runtimeTarget);
  if (!spec) {
    throw new Error(`Unsupported desktop vendor target: ${runtimeTarget}`);
  }

  // --skip-build can reuse an npm-prepared dist/ where split native tools were
  // moved into dist-native/<target>/vendor/. Restore the selected target's
  // binaries from dist-native (or packages/core/vendor) and prune foreign
  // platform directories so Desktop carries only this target's tools.
  // When QWEN_CODE_ROOT points at an older CLI checkout (e.g. v0.29.3 before
  // session-scan existed), only require helper tools that checkout provides.
  const declaresPlatforms = Array.isArray(
    sourceReleaseModule?.NATIVE_PLATFORM_SPECS,
  );
  const declaredTools = declaresPlatforms
    ? sourceReleaseModule.NATIVE_PLATFORM_SPECS.find(
        (entry) => entry?.id === runtimeTarget,
      )?.requiredTools
    : undefined;
  // Every desktop target ships at least one tool this script stages, so an
  // empty list — or one naming only tools it does not know — is contradictory
  // data rather than a usable declaration.
  const hasExplicitDeclaration =
    Array.isArray(declaredTools) &&
    VENDOR_TOOLS.some(({ tool }) => declaredTools.includes(tool));
  // Early releases (e.g. v0.29.4) load release-packages.mjs without exporting
  // NATIVE_PLATFORM_SPECS at all; their tool set is the pre-S3 table pinned
  // here. Every such release still exports other symbols, so a module with no
  // exports at all is truncated data, and a malformed export is a broken
  // matrix — neither is an early release.
  const earlyRelease =
    sourceReleaseModule !== null &&
    Object.keys(sourceReleaseModule).length > 0 &&
    !Object.hasOwn(sourceReleaseModule, 'NATIVE_PLATFORM_SPECS');
  // A matrix that is present but yields no usable declaration for this target —
  // an unloadable module, a non-array export, or an entry without a usable
  // requiredTools — is broken data and must fail closed even when no directory
  // trace of the tool exists to trip the heuristic below.
  const brokenMatrix =
    releaseMatrixPresent && !earlyRelease && !hasExplicitDeclaration;
  const requiredTools = hasExplicitDeclaration
    ? declaredTools
    : earlyRelease && LATE_SESSION_SCAN_TARGETS.has(runtimeTarget)
      ? spec.requiredTools.filter((tool) => tool !== 'session-scan')
      : spec.requiredTools;
  const splitLayout = isSplitNativeLayout(root, runtimeTarget);
  const vendorRoots = [
    path.join(root, 'dist-native', runtimeTarget, 'vendor'),
    path.join(root, 'packages', 'core', 'vendor'),
  ];
  const libVendorDir = path.join(runtimeLibDir, 'vendor');

  for (const { tool, binaryName, extraFiles } of VENDOR_TOOLS) {
    const leaf = binaryName(spec.os);
    const destToolDir = path.join(libVendorDir, tool);
    const destBinary = path.join(destToolDir, spec.vendorDir, leaf);
    const toolExpectedInRoot =
      tool === 'ripgrep' ||
      splitLayout ||
      fs.existsSync(path.join(root, 'packages', 'core', 'vendor', tool)) ||
      fs.existsSync(destToolDir);

    if (!fs.existsSync(destBinary)) {
      const sourceRootDir = vendorRoots.find((candidate) =>
        fs.existsSync(path.join(candidate, tool, spec.vendorDir, leaf)),
      );
      if (sourceRootDir) {
        const srcBinary = path.join(sourceRootDir, tool, spec.vendorDir, leaf);
        fs.mkdirSync(path.dirname(destBinary), { recursive: true });
        fs.copyFileSync(srcBinary, destBinary);
        for (const extra of extraFiles) {
          const srcExtra = path.join(sourceRootDir, tool, extra);
          if (fs.existsSync(srcExtra)) {
            fs.copyFileSync(srcExtra, path.join(destToolDir, extra));
          }
        }
      } else if (
        requiredTools.includes(tool) &&
        (hasExplicitDeclaration || brokenMatrix || toolExpectedInRoot)
      ) {
        throw new Error(
          `Required vendored binary missing for desktop target ${runtimeTarget}: vendor/${tool}/${spec.vendorDir}/${leaf}`,
        );
      }
    }

    if (
      fs.existsSync(destBinary) &&
      spec.os !== 'win32' &&
      process.platform !== 'win32'
    ) {
      fs.chmodSync(destBinary, 0o755);
    }

    if (fs.existsSync(destToolDir)) {
      const keep = new Set([spec.vendorDir, ...extraFiles]);
      for (const entry of fs.readdirSync(destToolDir)) {
        if (!keep.has(entry)) {
          fs.rmSync(path.join(destToolDir, entry), {
            recursive: true,
            force: true,
          });
        }
      }
      if (fs.readdirSync(destToolDir).length === 0) {
        fs.rmSync(destToolDir, { recursive: true, force: true });
      }
    }
  }
}

function copyDirectory(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter: (entry) => path.basename(entry) !== '.DS_Store',
  });
}

function recoverInterruptedRuntime() {
  for (const entry of fs.readdirSync(runtimeDir)) {
    if (!entry.startsWith('.prepare-')) continue;
    const staleRoot = path.join(runtimeDir, entry);
    const previousRoot = path.join(staleRoot, 'previous');
    if (!fs.existsSync(finalPackageRoot) && fs.existsSync(previousRoot)) {
      fs.renameSync(previousRoot, finalPackageRoot);
    }
    fs.rmSync(staleRoot, { recursive: true, force: true });
  }
}

function replaceRuntime() {
  const previousRoot = path.join(stagingRoot, 'previous');
  if (fs.existsSync(finalPackageRoot)) {
    fs.renameSync(finalPackageRoot, previousRoot);
  }
  try {
    fs.renameSync(packageRoot, finalPackageRoot);
  } catch (error) {
    if (fs.existsSync(previousRoot)) {
      fs.renameSync(previousRoot, finalPackageRoot);
    }
    throw error;
  }
}
