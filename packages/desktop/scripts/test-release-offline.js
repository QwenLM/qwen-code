// The sandboxed-build contract of the runtime preparation: QWEN_DESKTOP_OFFLINE=1
// (as the Flatpak manifest sets it), its gates and the Node cache. The PTY-tarball
// gate continues in test-release-offline-pty-tarballs.js, the switch itself and the
// pin fallbacks in test-release-offline-switch.js. Split from test-release.js, which
// builds the fixture and runs the networked arms first (AGENTS.md: new topic suites
// go into sibling files instead of being appended to large ones). Run through
// test-release.js.

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/**
 * Continues testRuntimePreparation on its fixture: everything the arms need
 * from the networked half is passed in, everything the remaining arms of
 * testRuntimePreparation need afterwards is returned, and the helpers the
 * sibling files (PTY-tarball gate, switch and pin fallbacks) continue on.
 */
export function testOfflineRuntimePreparation(fixture) {
  const {
    env,
    directory,
    nodePtyPins,
    archivePath,
    cachedArchivePath,
    checksumsPath,
    cacheDir,
    runtimeDir,
    testScript,
    fetchLog,
    npmLog,
    privateTmp,
  } = fixture;

  // --- Sandboxed-build contract: QWEN_DESKTOP_OFFLINE=1 (as the Flatpak
  // manifest sets it). Every scenario arms the fetch mock, so any accidental
  // network access shows up as fetch-log entries and fails the assertions.
  const offlineBase = { ...env, QWEN_DESKTOP_OFFLINE: '1' };
  const ptyTarballDir = path.join(directory, 'pty-tarballs');
  fs.mkdirSync(ptyTarballDir, { recursive: true });
  const stagedTarballs = Object.entries(nodePtyPins).map(([name, version]) => {
    const fileName = `@lydell__${name.slice('@lydell/'.length)}-${version}.tgz`;
    const tarball = path.join(ptyTarballDir, fileName);
    fs.writeFileSync(tarball, `tarball for ${name}@${version}`);
    return tarball;
  });
  // The first staged tarball under another absolute path (an opt-in arm
  // inherits it in a list).
  const tarballElsewhere = path.join(
    directory,
    'elsewhere',
    path.basename(stagedTarballs[0]),
  );
  const offlineArgs = () => ({
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs.join(path.delimiter),
    },
  });
  const restoreCache = () => {
    fs.copyFileSync(archivePath, cachedArchivePath);
    fs.copyFileSync(checksumsPath, path.join(cacheDir, 'SHASUMS256.txt'));
  };
  const assertNoStagingLeft = (why) =>
    assert.deepEqual(
      fs
        .readdirSync(runtimeDir)
        .filter((entry) => entry.startsWith('.prepare-')),
      [],
      why,
    );
  // The offline arms run with QWEN_DESKTOP_SKIP_BUILD=1 to stay fast. A
  // refusal that must be shown to happen before the BUILD stage runs
  // without it, so that an unchanged npm log is the proof.
  const offlineFullBuildArgs = () => {
    const options = offlineArgs();
    delete options.env.QWEN_DESKTOP_SKIP_BUILD;
    return options;
  };
  // Networked, the Node stage itself refuses a Node that does not match
  // .nvmrc — the same helper the offline gate calls, at its second site.
  // The fetch log starts empty: a wrong Node must be refused before the
  // checksum list is fetched, and the removal below must not erase that
  // evidence before it is asserted.
  {
    fs.rmSync(fetchLog, { force: true });
    const networkedNvmrcPath = path.join(directory, '.nvmrc');
    const networkedNvmrcBefore = fs.readFileSync(networkedNvmrcPath, 'utf8');
    fs.writeFileSync(
      networkedNvmrcPath,
      `${Number(process.versions.node.split('.')[0]) + 1}\n`,
    );
    try {
      const wrongNodeNetworked = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env,
      });
      assert.equal(wrongNodeNetworked.status, 1, wrongNodeNetworked.stderr);
      assert.match(
        wrongNodeNetworked.stderr,
        /does not match \.nvmrc major version \d+\. Run the correct Node/,
      );
      assert.equal(
        fs.existsSync(fetchLog),
        false,
        'a wrong Node must refuse before fetching',
      );
    } finally {
      fs.writeFileSync(networkedNvmrcPath, networkedNvmrcBefore);
    }
  }

  // Without npm_execpath the script refuses before anything is built or
  // staged: no npm call, no .prepare-* directory left behind. The build
  // stage runs npm, and the staging root is created outside the try whose
  // finally removes it — the refusal has to sit above both.
  {
    const npmLogBeforeNoNpm = fs.readFileSync(npmLog, 'utf8');
    const noNpmEnv = { ...env };
    delete noNpmEnv.npm_execpath;
    delete noNpmEnv.QWEN_DESKTOP_SKIP_BUILD;
    const noNpm = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: noNpmEnv,
    });
    assert.equal(noNpm.status, 1, noNpm.stderr);
    assert.match(
      noNpm.stderr,
      /npm_execpath is unavailable\. Run through npm\./,
    );
    assert.equal(
      fs.readFileSync(npmLog, 'utf8'),
      npmLogBeforeNoNpm,
      'a run without npm_execpath must refuse before npm is called',
    );
    assert.deepEqual(
      fs
        .readdirSync(runtimeDir)
        .filter((entry) => entry.startsWith('.prepare-')),
      [],
      'a run without npm_execpath must not leave a staging directory behind',
    );
  }

  // Offline without an explicitly named cache is refused before anything is
  // read: the predictable tmp default must not be trusted silently. (The
  // tarball list is valid here so that the run gets as far as the cache.)
  fs.rmSync(fetchLog, { force: true });
  const npmLogBeforeUnnamed = fs.existsSync(npmLog)
    ? fs.readFileSync(npmLog, 'utf8')
    : '';
  const ptyDirsBeforeUnnamed = fs
    .readdirSync(privateTmp)
    .filter((entry) => entry.startsWith('qwen-desktop-node-pty-'))
    .sort();
  // privateTmp belongs to this run alone, so "nothing left behind" is an
  // absolute statement: a baseline taken here would absorb a leak from the
  // networked arms above and never report it.
  assert.deepEqual(
    ptyDirsBeforeUnnamed,
    [],
    'no networked arm may leave a throwaway PTY install directory behind',
  );
  const offlineNoCacheDir = {
    ...offlineBase,
    QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs.join(path.delimiter),
  };
  delete offlineNoCacheDir.QWEN_DESKTOP_NODE_CACHE_DIR;
  const offlineUnnamedCache = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineNoCacheDir,
  });
  assert.equal(offlineUnnamedCache.status, 1, offlineUnnamedCache.stderr);
  assert.match(
    offlineUnnamedCache.stderr,
    /set QWEN_DESKTOP_NODE_CACHE_DIR to a prepared cache instead of falling back/,
  );
  // The precondition fires before the PTY packages are installed: nothing
  // reaches npm and no install directory is created.
  assert.equal(
    fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8') : '',
    npmLogBeforeUnnamed,
    'the refused offline run must not install the PTY packages first',
  );
  assert.deepEqual(
    fs
      .readdirSync(privateTmp)
      .filter((entry) => entry.startsWith('qwen-desktop-node-pty-'))
      .sort(),
    ptyDirsBeforeUnnamed,
  );
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
    'a refused offline run must not leave a staging directory behind',
  );

  // Offline without the tarball list: the actionable count message, not a
  // TypeError from a missing value.
  const offlineNoTarballs = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineBase,
  });
  assert.equal(offlineNoTarballs.status, 1, offlineNoTarballs.stderr);
  assert.match(
    offlineNoTarballs.stderr,
    /requires 2 PTY tarballs in QWEN_DESKTOP_PTY_TARBALLS, got 0/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'refused offline runs must not fetch anything',
  );
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
    'a refused offline run must not leave a staging directory behind',
  );

  // Fully populated stores: the whole runtime staging resolves offline, the
  // npm call runs with --offline, and the fetch log stays empty.
  fs.rmSync(fetchLog, { force: true });
  const checksumListBefore = fs.readFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    'utf8',
  );
  const cachedArchiveHashBefore = crypto
    .createHash('sha256')
    .update(fs.readFileSync(cachedArchivePath))
    .digest('hex');
  const npmLogBeforeHit = fs.readFileSync(npmLog, 'utf8');
  const offlineHit = spawnSync(process.execPath, [testScript], offlineArgs());
  assert.equal(offlineHit.status, 0, offlineHit.stderr);
  assert.match(offlineHit.stdout, /Using cached Node\.js runtime/);
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the offline gate must not fetch anything',
  );
  assert.doesNotMatch(
    offlineHit.stderr,
    /Could not refresh the runtime cache/,
    'an offline cache hit has no fresh list to persist and must skip the refresh',
  );
  // The offline contract is read-only: list and archive stay exactly as
  // they were.
  assert.equal(
    fs.readFileSync(path.join(cacheDir, 'SHASUMS256.txt'), 'utf8'),
    checksumListBefore,
    'an offline cache hit must leave the checksum list untouched',
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'an offline cache hit must leave the cached archive in place',
  );
  // …and byte-for-byte: a hit that wrote back to or truncated the archive
  // would still leave a file in place.
  assert.equal(
    crypto
      .createHash('sha256')
      .update(fs.readFileSync(cachedArchivePath))
      .digest('hex'),
    cachedArchiveHashBefore,
    'an offline cache hit must leave the cached archive byte-for-byte untouched',
  );
  // Only what this run appended: the log is append-only, and an earlier arm
  // already wrote a line that would satisfy a whole-log search.
  const offlineHitCalls = fs
    .readFileSync(npmLog, 'utf8')
    .slice(npmLogBeforeHit.length)
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(offlineHitCalls.length, 1, 'the offline hit must call npm once');
  const [offlineHitArgs] = offlineHitCalls;
  assert.ok(
    offlineHitArgs.includes('--offline') &&
      offlineHitArgs.filter((arg) => arg.endsWith('.tgz')).length === 2 &&
      offlineHitArgs
        .filter((arg) => arg.endsWith('.tgz'))
        .every((arg) => stagedTarballs.includes(arg)) &&
      offlineHitArgs.filter((arg) => arg.startsWith('@lydell/')).length === 0,
    'the offline PTY install must use --offline with the staged tarballs only',
  );
  // The install directory lives in this run's own temp directory (see
  // buildEnv): the snapshot assertions compare that one, not os.tmpdir().
  assert.equal(
    path.dirname(offlineHitArgs[offlineHitArgs.indexOf('--prefix') + 1]),
    privateTmp,
    "the throwaway install directory must live in this run's own temp directory",
  );
  // …and what npm installed from the staged tarballs is what the finished
  // runtime ships: each pinned package under lib/node_modules with the
  // stub's manifest, the prebuild addon beside it, the debug symbols
  // dropped on the way.
  for (const [packageName, pinnedVersion] of Object.entries(nodePtyPins)) {
    const shippedManifest = path.join(
      runtimeDir,
      'qwen-code',
      'lib',
      'node_modules',
      ...packageName.split('/'),
      'package.json',
    );
    assert.equal(
      fs.existsSync(shippedManifest),
      true,
      `the offline install must land ${packageName} in the finished runtime`,
    );
    const shipped = JSON.parse(fs.readFileSync(shippedManifest, 'utf8'));
    assert.equal(shipped.name, packageName);
    assert.equal(shipped.version, pinnedVersion);
  }
  const shippedPrebuild = Object.keys(nodePtyPins).find((name) =>
    name.startsWith('@lydell/node-pty-'),
  );
  const shippedAddonDir = path.join(
    runtimeDir,
    'qwen-code',
    'lib',
    'node_modules',
    ...shippedPrebuild.split('/'),
    'prebuilds',
    shippedPrebuild.slice('@lydell/node-pty-'.length),
  );
  assert.equal(
    fs.existsSync(path.join(shippedAddonDir, 'pty.node')),
    true,
    'the prebuild addon must land in the finished runtime',
  );
  assert.equal(
    fs.existsSync(path.join(shippedAddonDir, 'pty.pdb')),
    false,
    'the debug symbols must not be shipped',
  );

  const npmLogAfterHit = fs.readFileSync(npmLog, 'utf8');

  // A Node that does not match .nvmrc is reported as exactly that — not as
  // a broken cache, although the cache is keyed by the running Node's
  // version — and before the build stage pays for npm. Only .nvmrc
  // disagrees with the Node that runs the script, and the cache is broken
  // on purpose: with the two gate checks swapped, the cache check would
  // refuse first and this arm would see a cache message instead.
  const nvmrcPath = path.join(directory, '.nvmrc');
  const nvmrcBefore = fs.readFileSync(nvmrcPath, 'utf8');
  fs.writeFileSync(
    nvmrcPath,
    `${Number(process.versions.node.split('.')[0]) + 1}\n`,
  );
  fs.rmSync(cachedArchivePath, { force: true });
  try {
    const wrongNode = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: offlineFullBuildArgs().env,
    });
    assert.equal(wrongNode.status, 1, wrongNode.stderr);
    assert.match(
      wrongNode.stderr,
      /does not match \.nvmrc major version \d+\. Run the correct Node/,
    );
    assert.doesNotMatch(
      wrongNode.stderr,
      /is missing|does not list|failed checksum/,
      'a wrong Node must not be misreported as a broken cache',
    );
    assert.equal(
      fs.readFileSync(npmLog, 'utf8'),
      npmLogAfterHit,
      'a wrong Node must be refused before the build stage reaches npm',
    );
    assertNoStagingLeft('a wrong Node must be refused before any staging');
  } finally {
    fs.writeFileSync(nvmrcPath, nvmrcBefore);
    restoreCache();
  }

  // Missing checksum list: clear instruction, no network attempt.
  fs.rmSync(path.join(cacheDir, 'SHASUMS256.txt'), { force: true });
  const offlineNoList = spawnSync(
    process.execPath,
    [testScript],
    offlineArgs(),
  );
  assert.equal(offlineNoList.status, 1, offlineNoList.stderr);
  assert.match(offlineNoList.stderr, /SHASUMS256\.txt is missing/);
  assert.match(offlineNoList.stderr, /QWEN_DESKTOP_NODE_CACHE_DIR/);
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'the missing-list arm must leave the cached archive in place',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the missing-list arm must not fetch anything',
  );

  // The cache refusal must happen before the build stage pays for npm: the
  // same broken cache, but without QWEN_DESKTOP_SKIP_BUILD — if the gate
  // let the run pass, the npm build would show up in the stub's log before
  // the Node stage failed on the very same missing list.
  const npmLogBeforeUnbuilt = fs.readFileSync(npmLog, 'utf8');
  const offlineUnbuiltEnv = { ...offlineArgs().env };
  delete offlineUnbuiltEnv.QWEN_DESKTOP_SKIP_BUILD;
  const offlineUnbuilt = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineUnbuiltEnv,
  });
  assert.equal(offlineUnbuilt.status, 1, offlineUnbuilt.stderr);
  assert.match(offlineUnbuilt.stderr, /SHASUMS256\.txt is missing/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogBeforeUnbuilt,
    'the offline gate must refuse a broken cache before the build stage reaches npm',
  );
  assert.deepEqual(
    fs.readdirSync(runtimeDir).filter((entry) => entry.startsWith('.prepare-')),
    [],
    'a refused offline run must not leave a staging directory behind',
  );

  // Missing archive: names the cache and how to fill it. The arm runs
  // without QWEN_DESKTOP_SKIP_BUILD: an unchanged npm log proves the gate's
  // own archive-existence check refused before the build stage — the Node
  // stage would repeat the very same words, but only after npm build,
  // bundle and prepare:package had been paid for.
  fs.copyFileSync(checksumsPath, path.join(cacheDir, 'SHASUMS256.txt'));
  fs.rmSync(cachedArchivePath, { force: true });
  const offlineNoArchive = spawnSync(
    process.execPath,
    [testScript],
    offlineFullBuildArgs(),
  );
  assert.equal(offlineNoArchive.status, 1, offlineNoArchive.stderr);
  assert.match(offlineNoArchive.stderr, /is missing from/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogAfterHit,
    'a missing archive must be refused before the build stage reaches npm',
  );
  assertNoStagingLeft('a missing archive must be refused before any staging');
  assert.ok(
    offlineNoArchive.stderr.includes(cacheDir),
    'the missing-archive error must name the cache directory',
  );
  assert.match(
    offlineNoArchive.stderr,
    /Populate the cache with a networked run/,
  );
  assert.match(offlineNoArchive.stderr, /QWEN_DESKTOP_NODE_CACHE_DIR/);
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the missing-archive arm must leave the checksum list in place',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the missing-archive arm must not fetch anything',
  );

  // Corrupt archive: reported as kept, not as missing and not removed — the
  // checksum list may be the faulty side, and offline nothing is replaced.
  const listBeforeCorrupt = fs.readFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    'utf8',
  );
  fs.writeFileSync(cachedArchivePath, 'corrupt bytes');
  const offlineCorrupt = spawnSync(
    process.execPath,
    [testScript],
    offlineArgs(),
  );
  assert.equal(offlineCorrupt.status, 1, offlineCorrupt.stderr);
  assert.match(
    offlineCorrupt.stderr,
    /failed checksum validation \(it was kept/,
  );
  assert.equal(fs.existsSync(cachedArchivePath), true);
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the corrupt-archive arm must leave the checksum list in place',
  );
  assert.equal(
    fs.readFileSync(path.join(cacheDir, 'SHASUMS256.txt'), 'utf8'),
    listBeforeCorrupt,
    'the corrupt-archive arm must leave the checksum list untouched',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the corrupt-archive arm must not fetch anything',
  );
  // The gate hashes the archive itself: a corrupt cache is refused before
  // the build stage pays for npm, with the words the Node stage would use.
  const offlineCorruptUnbuilt = spawnSync(
    process.execPath,
    [testScript],
    offlineFullBuildArgs(),
  );
  assert.equal(offlineCorruptUnbuilt.status, 1, offlineCorruptUnbuilt.stderr);
  assert.match(
    offlineCorruptUnbuilt.stderr,
    /failed checksum validation \(it was kept/,
  );
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogAfterHit,
    'a corrupt cache must be refused before the build stage reaches npm',
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'the gate must leave the corrupt archive in place',
  );
  assertNoStagingLeft('a corrupt cache must be refused before any staging');
  // An archive that exists but cannot be read is not a checksum mismatch:
  // the gate names the cause (EACCES) instead of handing the entry to a
  // read. (File modes are honoured only where this runs: not on Windows, not
  // as root.)
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    // Without QWEN_DESKTOP_SKIP_BUILD, and against the gate's own wording: a
    // run that failed only later, on a raw read inside the Node stage, would
    // still say EACCES — after having paid for the build first.
    const npmLogBeforeUnreadable = fs.readFileSync(npmLog, 'utf8');
    fs.chmodSync(cachedArchivePath, 0o000);
    try {
      const offlineUnreadable = spawnSync(
        process.execPath,
        [testScript],
        offlineFullBuildArgs(),
      );
      assert.equal(offlineUnreadable.status, 1, offlineUnreadable.stderr);
      assert.match(
        offlineUnreadable.stderr,
        /cache entry .*\.tar\.gz cannot be inspected: EACCES/,
      );
      assert.equal(
        fs.readFileSync(npmLog, 'utf8'),
        npmLogBeforeUnreadable,
        'an unreadable archive must be refused before the build stage reaches npm',
      );
    } finally {
      fs.chmodSync(cachedArchivePath, 0o644);
    }
    assert.equal(
      fs.existsSync(cachedArchivePath),
      true,
      'an unreadable archive must be left in place',
    );
    assertNoStagingLeft('an unreadable archive must not reach any staging');
  }
  // A cache the build user cannot inspect is not a missing cache: a cache
  // directory without search permission, or a cache "directory" that is a
  // regular file, is reported with its own error code — not with the
  // instruction to repopulate a cache that may be present and correct.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(cacheDir, 0o000);
    try {
      const offlineUninspectable = spawnSync(
        process.execPath,
        [testScript],
        offlineArgs(),
      );
      assert.equal(offlineUninspectable.status, 1, offlineUninspectable.stderr);
      assert.match(
        offlineUninspectable.stderr,
        /cache entry .*SHASUMS256\.txt cannot be inspected: EACCES/,
      );
      assert.doesNotMatch(
        offlineUninspectable.stderr,
        /is missing/,
        'an uninspectable cache must not be reported as missing',
      );
    } finally {
      fs.chmodSync(cacheDir, 0o700);
    }
  }
  // A cache "directory" that is a regular file. POSIX reports the traversal
  // as ENOTDIR; Windows reports ENOENT for the same case (the repo records
  // the divergence in packages/serve/src/fs/paths.ts), which the gate rightly
  // reports as missing. So the strict wording is pinned per platform.
  const cacheAsFile = path.join(directory, 'cache-is-a-file');
  fs.writeFileSync(cacheAsFile, 'not a directory');
  const cacheAsFileEnv = { ...offlineArgs().env };
  cacheAsFileEnv.QWEN_DESKTOP_NODE_CACHE_DIR = cacheAsFile;
  const offlineCacheAsFile = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: cacheAsFileEnv,
  });
  assert.equal(offlineCacheAsFile.status, 1, offlineCacheAsFile.stderr);
  if (process.platform === 'win32') {
    assert.match(
      offlineCacheAsFile.stderr,
      /QWEN_DESKTOP_OFFLINE=1 and .*SHASUMS256\.txt is missing\./,
    );
  } else {
    assert.match(
      offlineCacheAsFile.stderr,
      /cache entry .*SHASUMS256\.txt cannot be inspected: ENOTDIR/,
    );
    assert.doesNotMatch(
      offlineCacheAsFile.stderr,
      /is missing/,
      'a cache path through a regular file must not be reported as missing',
    );
  }
  // Present is not usable: a directory, or a mode-000 file, where the
  // checksum list or the archive belongs is refused in the gate's own words
  // — not by a raw EISDIR/EACCES from a read further down. (Modes only where
  // they count: not on Windows, not as root.)
  const replaceWithDirectory = (entryPath) => {
    fs.rmSync(entryPath, { force: true });
    fs.mkdirSync(entryPath);
  };
  const offlineListPath = path.join(cacheDir, 'SHASUMS256.txt');
  replaceWithDirectory(offlineListPath);
  const offlineDirectoryList = spawnSync(
    process.execPath,
    [testScript],
    offlineArgs(),
  );
  assert.equal(offlineDirectoryList.status, 1, offlineDirectoryList.stderr);
  assert.match(
    offlineDirectoryList.stderr,
    /cache entry .*SHASUMS256\.txt cannot be inspected: not a regular file/,
  );
  assert.doesNotMatch(
    offlineDirectoryList.stderr,
    /EISDIR/,
    'a directory in place of the list must be refused by the gate, not by a read',
  );
  fs.rmdirSync(offlineListPath);
  restoreCache();
  replaceWithDirectory(cachedArchivePath);
  const offlineDirectoryArchive = spawnSync(
    process.execPath,
    [testScript],
    offlineArgs(),
  );
  assert.equal(
    offlineDirectoryArchive.status,
    1,
    offlineDirectoryArchive.stderr,
  );
  assert.match(
    offlineDirectoryArchive.stderr,
    /cache entry .*cannot be inspected: not a regular file/,
  );
  assert.doesNotMatch(offlineDirectoryArchive.stderr, /EISDIR/);
  fs.rmdirSync(cachedArchivePath);
  restoreCache();
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    fs.chmodSync(offlineListPath, 0o000);
    try {
      const offlineUnreadableList = spawnSync(
        process.execPath,
        [testScript],
        offlineArgs(),
      );
      assert.equal(
        offlineUnreadableList.status,
        1,
        offlineUnreadableList.stderr,
      );
      assert.match(
        offlineUnreadableList.stderr,
        /cache entry .*SHASUMS256\.txt cannot be inspected: EACCES/,
      );
      assert.doesNotMatch(
        offlineUnreadableList.stderr,
        /is missing/,
        'an unreadable list must not be reported as missing',
      );
    } finally {
      fs.chmodSync(offlineListPath, 0o644);
    }
  }

  // Foreign checksum list: the good archive must survive the failure.
  fs.copyFileSync(archivePath, cachedArchivePath);
  fs.writeFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    `deadbeef  node-v99.0.0.tar.gz\n`,
  );
  const foreignListBefore = fs.readFileSync(
    path.join(cacheDir, 'SHASUMS256.txt'),
    'utf8',
  );
  // Without QWEN_DESKTOP_SKIP_BUILD: an unchanged npm log proves the gate's
  // own foreign-list check refused before the build stage — the Node stage
  // would repeat the same words, but only after npm had been paid for.
  const offlineForeign = spawnSync(
    process.execPath,
    [testScript],
    offlineFullBuildArgs(),
  );
  assert.equal(offlineForeign.status, 1, offlineForeign.stderr);
  assert.match(offlineForeign.stderr, /does not list/);
  assert.match(offlineForeign.stderr, /Replace the checksum list in/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogAfterHit,
    'a foreign checksum list must be refused before the build stage reaches npm',
  );
  assertNoStagingLeft(
    'a foreign checksum list must be refused before any staging',
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'a foreign checksum list must not delete a good archive',
  );
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the foreign-list arm must leave its list in place',
  );
  assert.equal(
    fs.readFileSync(path.join(cacheDir, 'SHASUMS256.txt'), 'utf8'),
    foreignListBefore,
    'the foreign-list arm must leave its list untouched',
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the foreign-list arm must not fetch anything',
  );

  // The Node stage re-checks the cache at its point of use. The npm stub
  // runs between the gate and that re-check (it installs the PTY packages),
  // so a hook file lets an arm change the cache exactly there. The re-check
  // and the Node stage's own fallbacks answer with the same words on
  // purpose: the first arm below fails without the re-check, the other two
  // fail once the re-check and their fallback are both gone — the fallbacks
  // on their own are pinned further down, by arms that change the cache
  // after the re-check.
  const hookFile = path.join(directory, 'cache-hook.mjs');
  const runWithCacheHook = (statements) => {
    fs.writeFileSync(
      hookFile,
      "import fs from 'node:fs';\nimport path from 'node:path';\n" + statements,
    );
    return spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: { ...offlineArgs().env, QWEN_TEST_NPM_HOOK: hookFile },
    });
  };
  // The finished runtime, digested: a refusal after the gate must leave the
  // very files in place, not merely a directory that still exists — a
  // replaced runtime would carry its checksums.json just the same.
  const runtimeDigest = () => {
    const digest = crypto.createHash('sha256');
    const walk = (dir, rel) => {
      for (const entry of fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const entryPath = path.join(dir, entry.name);
        const entryRel = `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          digest.update(`d ${entryRel}\n`);
          walk(entryPath, entryRel);
        } else if (entry.isFile()) {
          digest.update(`f ${entryRel}\n`);
          digest.update(
            crypto
              .createHash('sha256')
              .update(fs.readFileSync(entryPath))
              .digest('hex'),
          );
          digest.update('\n');
        } else {
          digest.update(`o ${entryRel}\n`);
        }
      }
    };
    walk(path.join(runtimeDir, 'qwen-code'), '');
    return digest.digest('hex');
  };
  const finishedRuntimeBefore = runtimeDigest();
  const assertRuntimeUntouched = (why) => {
    assert.equal(
      runtimeDigest(),
      finishedRuntimeBefore,
      `${why} must not replace the finished runtime`,
    );
    assert.equal(fs.existsSync(fetchLog), false, `${why} must not fetch`);
    assertNoStagingLeft(`${why} must not leave a staging directory behind`);
  };
  // A list that disappears after the gate: reported with the gate's own
  // instruction — without the re-check this run dies on a raw ENOENT.
  restoreCache();
  const inStageNoList = runWithCacheHook(
    `fs.rmSync(path.join(${JSON.stringify(cacheDir)}, 'SHASUMS256.txt'), { force: true });\n`,
  );
  assert.equal(inStageNoList.status, 1, inStageNoList.stderr);
  assert.match(inStageNoList.stderr, /SHASUMS256\.txt is missing/);
  assert.doesNotMatch(inStageNoList.stderr, /ENOENT/);
  assertRuntimeUntouched('a cache broken after the gate');
  // An archive that disappears after the gate: the missing-archive refusal.
  restoreCache();
  const inStageNoArchive = runWithCacheHook(
    `fs.rmSync(${JSON.stringify(cachedArchivePath)}, { force: true });\n`,
  );
  assert.equal(inStageNoArchive.status, 1, inStageNoArchive.stderr);
  assert.match(inStageNoArchive.stderr, /is missing from/);
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
    true,
    'the in-stage missing-archive refusal must leave the list in place',
  );
  assertRuntimeUntouched('a cache broken after the gate');
  // A list swapped for a foreign one after the gate: refused as such, and
  // the good archive survives — offline nothing is deleted.
  restoreCache();
  const inStageForeign = runWithCacheHook(
    `fs.writeFileSync(path.join(${JSON.stringify(cacheDir)}, 'SHASUMS256.txt'), 'deadbeef  node-v99.0.0.tar.gz\\n');\n`,
  );
  assert.equal(inStageForeign.status, 1, inStageForeign.stderr);
  assert.match(inStageForeign.stderr, /does not list/);
  // The offline wording, not the networked one for a freshly fetched list:
  // only the offline fallback and the re-check name the cache's own list.
  assert.match(inStageForeign.stderr, /Replace the checksum list in/);
  assert.doesNotMatch(inStageForeign.stderr, /freshly fetched/);
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'an in-stage foreign list must not delete a good archive',
  );
  assertRuntimeUntouched('a cache broken after the gate');
  restoreCache();
  // An archive corrupted after the gate: the Node stage validates the copy
  // it makes, keeps the corrupt archive (offline nothing is deleted) and
  // refuses with the words the gate would have used.
  const inStageCorrupt = runWithCacheHook(
    `fs.writeFileSync(${JSON.stringify(cachedArchivePath)}, 'corrupt bytes');\n`,
  );
  assert.equal(inStageCorrupt.status, 1, inStageCorrupt.stderr);
  assert.match(
    inStageCorrupt.stderr,
    /failed checksum validation \(it was kept/,
  );
  assert.equal(
    fs.existsSync(cachedArchivePath),
    true,
    'the Node stage must keep an archive that failed validation offline',
  );
  assert.equal(
    fs.readFileSync(cachedArchivePath, 'utf8'),
    'corrupt bytes',
    'the kept archive must be the corrupt one, untouched',
  );
  assertRuntimeUntouched('a cache broken after the gate');
  restoreCache();

  // The fallbacks behind the re-check, each on its own. A cache that changes
  // only after that re-check — between its read of the list and the Node
  // stage's own — never trips it, so only the stage's fallback answers. The
  // arms above cover those fallbacks only together with the re-check (both
  // word a refusal identically); these two fail on their fallback alone. The
  // fetch mock makes the change at that second read of the cached list.
  // Offline nothing is deleted either way, and the words are the gate's.
  const refusalLine = (stderr) =>
    stderr.split('\n').find((line) => line.startsWith('Error: '));
  for (const [cacheChange, gateRefusal] of [
    ['foreign-list', offlineForeign],
    ['vanish-archive', offlineNoArchive],
  ]) {
    restoreCache();
    const afterRecheckArgs = offlineArgs();
    afterRecheckArgs.env.QWEN_TEST_NODE_CACHE_RACE = cacheChange;
    afterRecheckArgs.env.QWEN_TEST_NODE_CACHED_LIST = path.join(
      cacheDir,
      'SHASUMS256.txt',
    );
    fs.rmSync(fetchLog, { force: true });
    const afterRecheck = spawnSync(
      process.execPath,
      [testScript],
      afterRecheckArgs,
    );
    assert.equal(afterRecheck.status, 1, afterRecheck.stderr);
    assert.ok(refusalLine(gateRefusal.stderr), 'the gate refused this cache');
    assert.equal(
      refusalLine(afterRecheck.stderr),
      refusalLine(gateRefusal.stderr),
      'a cache broken after the re-check must be refused with the gate words',
    );
    if (cacheChange === 'foreign-list') {
      assert.match(afterRecheck.stderr, /Replace the checksum list in/);
      assert.equal(
        crypto
          .createHash('sha256')
          .update(fs.readFileSync(cachedArchivePath))
          .digest('hex'),
        crypto
          .createHash('sha256')
          .update(fs.readFileSync(archivePath))
          .digest('hex'),
        'a list swapped after the re-check must not touch the good archive',
      );
    } else {
      assert.match(afterRecheck.stderr, /is missing from/);
      assert.equal(
        fs.existsSync(path.join(cacheDir, 'SHASUMS256.txt')),
        true,
        'the fallback for an archive that vanished must leave the list in place',
      );
    }
    assertRuntimeUntouched('a cache broken after the re-check');
  }
  restoreCache();

  // The sibling files continue on the same fixture and on these helpers; each
  // notes in `started` that it ran, so a dropped call cannot skip it quietly.
  return {
    offlineNoCacheDir,
    helpers: {
      assertNoStagingLeft,
      offlineArgs,
      offlineBase,
      ptyTarballDir,
      restoreCache,
      stagedTarballs,
      tarballElsewhere,
      started: [],
    },
  };
}
