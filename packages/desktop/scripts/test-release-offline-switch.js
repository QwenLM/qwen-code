// The switch itself and the cache states around it: what the gate demands only
// when it is on, how the literal is read, how a prepared cache behaves in either
// mode — and the prebuild pin fallbacks that end the contract with the fixture as
// it arrived. Continues test-release-offline.js on the same fixture and helpers
// (AGENTS.md: new topic suites go into sibling files instead of being appended to
// large ones). Run through test-release.js.

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/**
 * Everything the arms need from the first half is passed in; the last arm puts
 * the fixture back as it arrived.
 */
export function testOfflineSwitch(fixture, helpers) {
  const {
    archiveName,
    cacheDir,
    cachedArchivePath,
    directory,
    env,
    fetchLog,
    nodePtyPins,
    nodeVersion,
    npmLog,
    runtimeDir,
    sourceRoot,
    testScript,
  } = fixture;
  const {
    assertNoStagingLeft,
    offlineArgs,
    offlineBase,
    restoreCache,
    stagedTarballs,
    tarballElsewhere,
  } = helpers;
  helpers.started.push('switch');

  // The gate is opt-in, and so are its requirements. Networked without
  // QWEN_DESKTOP_NODE_CACHE_DIR the default cache under the temp directory
  // serves (TMPDIR keeps it inside the fixture) …
  const defaultCacheTmp = fs.mkdtempSync(
    path.join(directory, 'default-cache-'),
  );
  // Windows resolves its temp directory from TEMP/TMP and ignores TMPDIR,
  // so both names are pointed at the fixture as well.
  const networkedDefaultCacheEnv = {
    ...env,
    TMPDIR: defaultCacheTmp,
    TEMP: defaultCacheTmp,
    TMP: defaultCacheTmp,
  };
  delete networkedDefaultCacheEnv.QWEN_DESKTOP_NODE_CACHE_DIR;
  const networkedDefaultCache = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: networkedDefaultCacheEnv,
  });
  assert.equal(networkedDefaultCache.status, 0, networkedDefaultCache.stderr);
  assert.ok(
    fs.existsSync(
      path.join(
        defaultCacheTmp,
        'qwen-desktop-node-cache',
        `v${nodeVersion}`,
        archiveName,
      ),
    ),
    'a networked run must fill the default cache',
  );

  // … and networked with a tarball list present the list is ignored: the
  // registry pins are installed, without --offline.
  fs.rmSync(fetchLog, { force: true });
  const npmLogBeforeList = fs.readFileSync(npmLog, 'utf8');
  const networkedWithList = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...env,
      QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs.join(path.delimiter),
    },
  });
  assert.equal(networkedWithList.status, 0, networkedWithList.stderr);
  const networkedWithListCalls = fs
    .readFileSync(npmLog, 'utf8')
    .slice(npmLogBeforeList.length)
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(networkedWithListCalls.length, 1);
  const [networkedWithListArgs] = networkedWithListCalls;
  assert.deepEqual(
    networkedWithListArgs.filter((arg) => arg.startsWith('@lydell/')),
    ['@lydell/node-pty@0.0.0-test', '@lydell/node-pty-darwin-x64@0.0.0-test'],
  );
  assert.equal(networkedWithListArgs.includes('--offline'), false);
  assert.equal(
    networkedWithListArgs.some((arg) => arg.endsWith('.tgz')),
    false,
    'a networked install must not use the staged tarballs',
  );

  // The list is validated offline only: a networked run that inherits a
  // stale or invalid list is not refused for it — it builds exactly as if
  // the variable were unset (README: the list applies "with
  // QWEN_DESKTOP_OFFLINE=1").
  const npmLogBeforeBadList = fs.readFileSync(npmLog, 'utf8');
  const networkedWithBadList = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...env,
      QWEN_DESKTOP_PTY_TARBALLS: [
        `--prefix=${stagedTarballs[0]}`,
        tarballElsewhere,
      ].join(path.delimiter),
    },
  });
  assert.equal(networkedWithBadList.status, 0, networkedWithBadList.stderr);
  const networkedWithBadListCalls = fs
    .readFileSync(npmLog, 'utf8')
    .slice(npmLogBeforeBadList.length)
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(networkedWithBadListCalls.length, 1);
  assert.deepEqual(
    networkedWithBadListCalls[0].filter((arg) => arg.startsWith('@lydell/')),
    ['@lydell/node-pty@0.0.0-test', '@lydell/node-pty-darwin-x64@0.0.0-test'],
  );
  assert.equal(networkedWithBadListCalls[0].includes('--offline'), false);

  // The switch is the literal '1': '0' and 'true' leave a run networked. A
  // truthiness test would send a user who turns the flag off with
  // QWEN_DESKTOP_OFFLINE=0 into offline mode — demanding a named cache and a
  // tarball list, and refusing the build. Without a named cache and without
  // tarballs, every one of the four checks would refuse such a run; the
  // default cache lives in this run's private temp directory.
  for (const flag of ['0', 'true']) {
    fs.rmSync(fetchLog, { force: true });
    const flagOffEnv = { ...env, QWEN_DESKTOP_OFFLINE: flag };
    delete flagOffEnv.QWEN_DESKTOP_NODE_CACHE_DIR;
    const networkedFlagOff = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: flagOffEnv,
    });
    assert.equal(
      networkedFlagOff.status,
      0,
      `${flag}: ${networkedFlagOff.stderr}`,
    );
    assert.equal(
      fs.existsSync(fetchLog),
      true,
      `${flag}: a run with the switch off fetches from the registry`,
    );
  }

  // A read-only prepared cache stays usable: a networked run warns instead
  // of failing when it cannot refresh the cache, and a corrupt cached
  // archive is reported rather than masked by a raw permission error.
  // (chmod means nothing to root and little on Windows.)
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    // A copy failure is neither a checksum failure nor a reason to download:
    // the run reports the copy error and the cached archive stays.
    fs.chmodSync(cachedArchivePath, 0o000);
    try {
      const copyFailure = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env,
      });
      assert.equal(copyFailure.status, 1, copyFailure.stderr);
      assert.match(
        copyFailure.stderr,
        /Could not copy the cached .* into the staging directory/,
      );
      assert.equal(
        fs.existsSync(cachedArchivePath),
        true,
        'a copy failure must keep the cached archive',
      );
    } finally {
      fs.chmodSync(cachedArchivePath, 0o644);
    }
    fs.chmodSync(cacheDir, 0o555);
    try {
      const readOnlyHit = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env,
      });
      assert.equal(readOnlyHit.status, 0, readOnlyHit.stderr);
      assert.match(readOnlyHit.stdout, /Using cached Node\.js runtime/);
      assert.match(readOnlyHit.stderr, /Could not refresh the runtime cache/);
      fs.chmodSync(cacheDir, 0o755);
      fs.writeFileSync(cachedArchivePath, 'corrupt bytes');
      fs.chmodSync(cacheDir, 0o555);
      // Networked over a read-only cache with a corrupt archive: the bad
      // file stays, the run says so in a warning of its own and downloads a
      // fresh copy.
      const readOnlyCorruptNetworked = spawnSync(
        process.execPath,
        [testScript],
        { encoding: 'utf8', env },
      );
      assert.equal(
        readOnlyCorruptNetworked.status,
        0,
        readOnlyCorruptNetworked.stderr,
      );
      assert.match(
        readOnlyCorruptNetworked.stderr,
        /failed checksum validation and could not be removed/,
      );
      assert.ok(
        fs.readFileSync(fetchLog, 'utf8').includes(archiveName),
        'the networked run must download a fresh copy of the corrupt archive',
      );
      assert.equal(fs.existsSync(cachedArchivePath), true);
      // Offline the same cache is refused, and the archive is kept as well.
      const readOnlyCorrupt = spawnSync(
        process.execPath,
        [testScript],
        offlineArgs(),
      );
      assert.equal(readOnlyCorrupt.status, 1, readOnlyCorrupt.stderr);
      assert.match(
        readOnlyCorrupt.stderr,
        /failed checksum validation \(it was kept/,
      );
      assert.equal(fs.existsSync(cachedArchivePath), true);
    } finally {
      fs.chmodSync(cacheDir, 0o755);
      restoreCache();
    }
  }

  // A read error while validating the staged copy is no verdict on the
  // archive. The catch around the validation used to take it for a mismatch:
  // networked, it deleted a valid cached archive and fell back to a
  // download; offline, it reported a failed checksum validation that never
  // ran. Now the run names the read error and the cached archive stays as it
  // was, in both modes. (The fetch mock fails that one read; no chmod is
  // involved, so the arm runs on every platform.)
  {
    restoreCache();
    const hashBefore = crypto
      .createHash('sha256')
      .update(fs.readFileSync(cachedArchivePath))
      .digest('hex');
    fs.rmSync(fetchLog, { force: true });
    const networkedReadError = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: { ...env, QWEN_TEST_NODE_STAGED_READ_ERROR: 'EIO' },
    });
    assert.equal(networkedReadError.status, 1, networkedReadError.stderr);
    assert.match(
      networkedReadError.stderr,
      /Could not read the staged copy of the cached .* for checksum validation: EIO; the cached archive was kept/,
    );
    assert.doesNotMatch(
      networkedReadError.stdout,
      /Using cached Node\.js runtime/,
    );
    assert.equal(
      fs.existsSync(fetchLog) &&
        fs.readFileSync(fetchLog, 'utf8').includes(archiveName),
      false,
      'a read error must not be answered with a download',
    );
    assert.equal(
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(cachedArchivePath))
        .digest('hex'),
      hashBefore,
      'a read error must leave the cached archive as it was',
    );
    // Offline the same read error is fatal as well, under its own name.
    fs.rmSync(fetchLog, { force: true });
    const offlineReadArgs = offlineArgs();
    offlineReadArgs.env.QWEN_TEST_NODE_STAGED_READ_ERROR = 'EIO';
    const offlineReadError = spawnSync(
      process.execPath,
      [testScript],
      offlineReadArgs,
    );
    assert.equal(offlineReadError.status, 1, offlineReadError.stderr);
    assert.match(
      offlineReadError.stderr,
      /Could not read the staged copy of the cached .* for checksum validation: EIO; the cached archive was kept/,
    );
    assert.doesNotMatch(
      offlineReadError.stderr,
      /failed checksum validation/,
      'a read error is not a checksum verdict',
    );
    assert.equal(
      fs.existsSync(fetchLog),
      false,
      'an offline read error must not fetch anything',
    );
    assert.equal(
      crypto
        .createHash('sha256')
        .update(fs.readFileSync(cachedArchivePath))
        .digest('hex'),
      hashBefore,
      'an offline read error must leave the cached archive as it was',
    );
    assertNoStagingLeft(
      'a run refused by a read error must not leave a staging directory behind',
    );
  }

  // A target the repo pins nothing for must still produce a runtime: the
  // degrade arm fires on a dropped pin, not on an unknown target, and failing
  // there would trade a missing Web Terminal for no app at all (#11872).
  // Emptying optionalDependencies reproduces that for this fixture's target,
  // which desktopTarget() accepts.
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({ version: '0.0.0-test' }),
  );
  const degraded = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(degraded.status, 0, degraded.stderr);
  assert.match(degraded.stderr, /@lydell\/node-pty is not pinned/);
  assert.equal(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'lib', 'node_modules')),
    false,
  );

  // A missing target-specific prebuild pin should identify that package
  // instead of blaming the wrapper package, which remains pinned here.
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({
      version: '0.0.0-test',
      optionalDependencies: { '@lydell/node-pty': '1.2.0-beta.10' },
    }),
  );
  const missingPrebuild = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env,
  });
  assert.equal(missingPrebuild.status, 0, missingPrebuild.stderr);
  assert.match(
    missingPrebuild.stderr,
    /@lydell\/node-pty-darwin-x64 is not pinned/,
  );
  // Offline the sibling shape degrades the same way: the wrapper stays
  // pinned, only the prebuild pin is missing. The gate skips (nothing to
  // check a tarball list against), npm is never reached, nothing is staged.
  fs.rmSync(fetchLog, { force: true });
  const npmLogBeforeOfflinePrebuild = fs.readFileSync(npmLog, 'utf8');
  const offlineMissingPrebuild = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineBase,
  });
  assert.equal(offlineMissingPrebuild.status, 0, offlineMissingPrebuild.stderr);
  assert.match(
    offlineMissingPrebuild.stderr,
    /@lydell\/node-pty-darwin-x64 is not pinned/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the offline prebuild-missing run must not fetch anything',
  );
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogBeforeOfflinePrebuild,
    'the offline prebuild-missing run must not reach npm',
  );
  assert.equal(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'lib', 'node_modules')),
    false,
    'the offline prebuild-missing run must stage no PTY packages',
  );

  // Offline the gate's skip branch must behave identically: with a dropped
  // pin there is nothing to validate a tarball list against, so the gate
  // must not demand one — the run proceeds and the Node stage degrades
  // exactly as it does networked.
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({ version: '0.0.0-test' }),
  );
  fs.rmSync(fetchLog, { force: true });
  const npmLogBeforeOfflineDegraded = fs.readFileSync(npmLog, 'utf8');
  const offlineDegraded = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineBase,
  });
  assert.equal(offlineDegraded.status, 0, offlineDegraded.stderr);
  assert.match(offlineDegraded.stderr, /@lydell\/node-pty is not pinned/);
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the offline degrade arm must not fetch anything',
  );
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogBeforeOfflineDegraded,
    'the degraded offline run must not reach npm',
  );
  assert.equal(
    fs.existsSync(path.join(runtimeDir, 'qwen-code', 'lib', 'node_modules')),
    false,
    'the offline degrade arm must stage no PTY packages',
  );
  // The fixture leaves as it arrived: the missing-pin arms above wrote
  // synthetic manifests, and the remaining arms of testRuntimePreparation
  // expect the pins they were built with.
  fs.writeFileSync(
    path.join(sourceRoot, 'package.json'),
    JSON.stringify({
      version: '0.0.0-test',
      optionalDependencies: nodePtyPins,
    }),
  );
}
