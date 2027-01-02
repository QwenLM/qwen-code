// The PTY-tarball gate of the sandboxed-build contract: count, name and version
// of QWEN_DESKTOP_PTY_TARBALLS against the pins, absolute paths, duplicates, an
// entry that vanishes during the build window, and a temp directory that cannot
// hold the install directory. Continues test-release-offline.js on the same fixture
// and helpers (AGENTS.md: new topic suites go into sibling files instead of being
// appended to large ones). Run through test-release.js.

import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/**
 * Everything the arms need from the first half is passed in; this half leaves
 * nothing behind that a later arm needs.
 */
export function testOfflinePtyTarballs(fixture, helpers) {
  const { directory, fetchLog, npmLog, privateTmp, testScript } = fixture;
  const {
    assertNoStagingLeft,
    offlineArgs,
    offlineBase,
    ptyTarballDir,
    restoreCache,
    stagedTarballs,
    tarballElsewhere,
  } = helpers;
  helpers.started.push('pty-tarballs');

  // PTY tarball validation: count and name/version against the pins. From
  // here on, nothing may reach npm and no throwaway install directory may
  // appear until a list is accepted.
  restoreCache();
  const npmLogBefore = fs.existsSync(npmLog)
    ? fs.readFileSync(npmLog, 'utf8')
    : '';
  const ptyInstallDirs = () =>
    fs
      .readdirSync(privateTmp)
      .filter((entry) => entry.startsWith('qwen-desktop-node-pty-'))
      .sort();
  const ptyInstallDirsBefore = ptyInstallDirs();
  assert.deepEqual(
    ptyInstallDirsBefore,
    [],
    'no offline arm before the tarball checks may leave a throwaway PTY ' +
      'install directory behind',
  );
  const offlineWrongCount = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs[0],
    },
  });
  assert.equal(offlineWrongCount.status, 1, offlineWrongCount.stderr);
  assert.match(offlineWrongCount.stderr, /requires 2 PTY tarballs/);
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the wrong-count arm must not fetch anything',
  );
  // The same refusal without QWEN_DESKTOP_SKIP_BUILD: the build stage's npm
  // calls never show up in the log, so the PTY gate refused before them.
  const offlineWrongCountBuiltEnv = {
    ...offlineBase,
    QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs[0],
  };
  delete offlineWrongCountBuiltEnv.QWEN_DESKTOP_SKIP_BUILD;
  const offlineWrongCountBuilt = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: offlineWrongCountBuiltEnv,
  });
  assert.equal(offlineWrongCountBuilt.status, 1, offlineWrongCountBuilt.stderr);
  assert.match(offlineWrongCountBuilt.stderr, /requires 2 PTY tarballs/);
  assert.equal(
    fs.readFileSync(npmLog, 'utf8'),
    npmLogBefore,
    'the PTY-tarball gate must refuse before the build stage reaches npm',
  );
  // A directory named like an expected tarball exists, but is not a file:
  // the gate says so before the build stage instead of letting npm find out
  // after it. (It carries the expected name, so the set check passes and the
  // entry check is what refuses.)
  const lookalikeDir = path.join(directory, 'tarball-lookalike');
  const tarballLookalike = path.join(
    lookalikeDir,
    path.basename(stagedTarballs[0]),
  );
  fs.mkdirSync(tarballLookalike, { recursive: true });
  try {
    const lookalikeEnv = {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: `${tarballLookalike}${path.delimiter}${stagedTarballs[1]}`,
    };
    delete lookalikeEnv.QWEN_DESKTOP_SKIP_BUILD;
    const offlineLookalike = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: lookalikeEnv,
    });
    assert.equal(offlineLookalike.status, 1, offlineLookalike.stderr);
    assert.match(
      offlineLookalike.stderr,
      /QWEN_DESKTOP_PTY_TARBALLS\[0\] does not point at a regular file/,
    );
    assert.equal(
      fs.readFileSync(npmLog, 'utf8'),
      npmLogBefore,
      'a non-file tarball entry must be refused before the build stage reaches npm',
    );
  } finally {
    fs.rmSync(lookalikeDir, { recursive: true, force: true });
  }
  // An entry whose metadata cannot be read keeps its own cause — a parent
  // directory without search permission is not a "missing file" — and a
  // regular file nobody can read is refused as unreadable. Both before the
  // build stage. (File modes are honoured only where this runs: not on
  // Windows, not as root.)
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const lockedDir = path.join(directory, 'tarball-locked');
    const lockedTarball = path.join(
      lockedDir,
      path.basename(stagedTarballs[0]),
    );
    fs.mkdirSync(lockedDir);
    fs.copyFileSync(stagedTarballs[0], lockedTarball);
    fs.chmodSync(lockedDir, 0o000);
    try {
      const lockedEnv = {
        ...offlineBase,
        QWEN_DESKTOP_PTY_TARBALLS: `${lockedTarball}${path.delimiter}${stagedTarballs[1]}`,
      };
      delete lockedEnv.QWEN_DESKTOP_SKIP_BUILD;
      const offlineLocked = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env: lockedEnv,
      });
      assert.equal(offlineLocked.status, 1, offlineLocked.stderr);
      assert.match(
        offlineLocked.stderr,
        /QWEN_DESKTOP_PTY_TARBALLS\[0\] cannot be inspected: .* \(EACCES\)/,
      );
      assert.doesNotMatch(
        offlineLocked.stderr,
        /points at a missing file/,
        'an entry that cannot be inspected is not a missing file',
      );
      assert.equal(
        fs.readFileSync(npmLog, 'utf8'),
        npmLogBefore,
        'an uninspectable tarball entry must be refused before the build stage reaches npm',
      );
    } finally {
      fs.chmodSync(lockedDir, 0o700);
      fs.rmSync(lockedDir, { recursive: true, force: true });
    }
    const unreadableDir = path.join(directory, 'tarball-unreadable');
    const unreadableTarball = path.join(
      unreadableDir,
      path.basename(stagedTarballs[0]),
    );
    fs.mkdirSync(unreadableDir);
    fs.copyFileSync(stagedTarballs[0], unreadableTarball);
    fs.chmodSync(unreadableTarball, 0o000);
    try {
      const unreadableEnv = {
        ...offlineBase,
        QWEN_DESKTOP_PTY_TARBALLS: `${unreadableTarball}${path.delimiter}${stagedTarballs[1]}`,
      };
      delete unreadableEnv.QWEN_DESKTOP_SKIP_BUILD;
      const offlineUnreadableTarball = spawnSync(
        process.execPath,
        [testScript],
        { encoding: 'utf8', env: unreadableEnv },
      );
      assert.equal(
        offlineUnreadableTarball.status,
        1,
        offlineUnreadableTarball.stderr,
      );
      assert.match(
        offlineUnreadableTarball.stderr,
        /QWEN_DESKTOP_PTY_TARBALLS\[0\] is not readable: .* \(EACCES\)/,
      );
      assert.equal(
        fs.readFileSync(npmLog, 'utf8'),
        npmLogBefore,
        'an unreadable tarball entry must be refused before the build stage reaches npm',
      );
    } finally {
      fs.rmSync(unreadableDir, { recursive: true, force: true });
    }
  }
  const renamed = path.join(ptyTarballDir, '@lydell__node-pty-9.9.9.tgz');
  fs.renameSync(stagedTarballs[0], renamed);
  const offlineWrongVersion = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: `${renamed}${path.delimiter}${stagedTarballs[1]}`,
    },
  });
  assert.equal(offlineWrongVersion.status, 1, offlineWrongVersion.stderr);
  assert.match(
    offlineWrongVersion.stderr,
    /expects @lydell__node-pty-0\.0\.0-test\.tgz/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the wrong-version arm must not fetch anything',
  );
  // The same wrong entry in reversed order is blamed at its own index, not
  // at the correct entry that merely sits first.
  const offlineWrongVersionReversed = spawnSync(
    process.execPath,
    [testScript],
    {
      encoding: 'utf8',
      env: {
        ...offlineBase,
        QWEN_DESKTOP_PTY_TARBALLS: `${stagedTarballs[1]}${path.delimiter}${renamed}`,
      },
    },
  );
  assert.equal(
    offlineWrongVersionReversed.status,
    1,
    offlineWrongVersionReversed.stderr,
  );
  assert.match(
    offlineWrongVersionReversed.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[1\] holds/,
  );
  assert.doesNotMatch(
    offlineWrongVersionReversed.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\]/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the reversed wrong-version arm must not fetch anything',
  );
  fs.renameSync(renamed, stagedTarballs[0]);
  restoreCache();

  // Tarball paths are validated before npm sees them: a relative path, a
  // missing file and an operand npm would parse as an option are each
  // refused by name, and no npm call happens.
  // Not path.relative(process.cwd(), …): on Windows it returns the absolute
  // path unchanged as soon as cwd and the temp directory sit on different
  // drives, and the arm would feed an absolute operand.
  const relativeTarball = path.join(
    'relative-tarballs',
    path.basename(stagedTarballs[0]),
  );
  assert.equal(path.isAbsolute(relativeTarball), false);
  const tarballRelative = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [relativeTarball, stagedTarballs[1]].join(
        path.delimiter,
      ),
    },
  });
  assert.equal(tarballRelative.status, 1, tarballRelative.stderr);
  assert.match(
    tarballRelative.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\] must be the absolute path/,
  );
  const tarballMissing = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [tarballElsewhere, stagedTarballs[1]].join(
        path.delimiter,
      ),
    },
  });
  assert.equal(tarballMissing.status, 1, tarballMissing.stderr);
  assert.match(
    tarballMissing.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\] points at a missing file/,
  );
  // path.basename() hides a leading option; npm would not.
  const tarballOption = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [
        `--prefix=${stagedTarballs[0]}`,
        stagedTarballs[1],
      ].join(path.delimiter),
    },
  });
  assert.equal(tarballOption.status, 1, tarballOption.stderr);
  assert.match(
    tarballOption.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[0\] must be the absolute path/,
  );
  // Duplicate basenames: the multiset comparison refuses them without a
  // blamable index — both entries are names the pins do expect.
  const offlineDuplicate = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [stagedTarballs[0], stagedTarballs[0]].join(
        path.delimiter,
      ),
    },
  });
  assert.equal(offlineDuplicate.status, 1, offlineDuplicate.stderr);
  assert.match(offlineDuplicate.stderr, /QWEN_DESKTOP_PTY_TARBALLS holds/);
  assert.doesNotMatch(
    offlineDuplicate.stderr,
    /QWEN_DESKTOP_PTY_TARBALLS\[\d+\]/,
  );
  assert.equal(
    fs.existsSync(fetchLog),
    false,
    'the duplicate arm must not fetch anything',
  );

  assert.equal(
    fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8') : '',
    npmLogBefore,
    'a rejected tarball list must not reach npm',
  );
  assert.deepEqual(
    ptyInstallDirs(),
    ptyInstallDirsBefore,
    'a rejected tarball list must not leave a throwaway install directory',
  );
  // Each refusal shape also without QWEN_DESKTOP_SKIP_BUILD: the build
  // stage's npm calls never show up, so the gate refused before them — not
  // only for the wrong-count shape above.
  const refusedBeforeTheBuild = (what, list) => {
    const builtEnv = {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: list.join(path.delimiter),
    };
    delete builtEnv.QWEN_DESKTOP_SKIP_BUILD;
    const refused = spawnSync(process.execPath, [testScript], {
      encoding: 'utf8',
      env: builtEnv,
    });
    assert.equal(refused.status, 1, `${what}: ${refused.stderr}`);
    assert.equal(
      fs.readFileSync(npmLog, 'utf8'),
      npmLogBefore,
      `${what} must be refused before the build stage reaches npm`,
    );
  };
  refusedBeforeTheBuild('a relative path', [
    relativeTarball,
    stagedTarballs[1],
  ]);
  refusedBeforeTheBuild('a missing file', [
    tarballElsewhere,
    stagedTarballs[1],
  ]);
  refusedBeforeTheBuild('an option-looking path', [
    `--prefix=${stagedTarballs[0]}`,
    stagedTarballs[1],
  ]);
  refusedBeforeTheBuild('a duplicate entry', [
    stagedTarballs[0],
    stagedTarballs[0],
  ]);
  fs.renameSync(stagedTarballs[0], renamed);
  try {
    refusedBeforeTheBuild('a wrong version', [renamed, stagedTarballs[1]]);
  } finally {
    fs.renameSync(renamed, stagedTarballs[0]);
  }
  // A tarball that disappears during the build window: the list is checked
  // again where it is used, so the run still names the entry. npm's raw
  // ENOENT would say which file it missed — not that a
  // QWEN_DESKTOP_PTY_TARBALLS entry went missing between gate and install.
  // (The npm stub removes the tarball when the first build call runs; later
  // build calls run the same hook, so the removal tolerates its own work.)
  {
    const vanishedTarball = stagedTarballs[1];
    const tarballBytes = fs.readFileSync(vanishedTarball);
    const removesStagedTarball = path.join(
      directory,
      'removes-staged-tarball.mjs',
    );
    fs.writeFileSync(
      removesStagedTarball,
      `import fs from 'node:fs';\nfs.rmSync(${JSON.stringify(vanishedTarball)}, { force: true });\n`,
    );
    try {
      const vanishedEnv = {
        ...offlineBase,
        QWEN_DESKTOP_PTY_TARBALLS: stagedTarballs.join(path.delimiter),
        QWEN_TEST_NPM_HOOK: removesStagedTarball,
      };
      delete vanishedEnv.QWEN_DESKTOP_SKIP_BUILD;
      const offlineVanished = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env: vanishedEnv,
      });
      assert.equal(offlineVanished.status, 1, offlineVanished.stderr);
      assert.match(
        offlineVanished.stderr,
        /QWEN_DESKTOP_PTY_TARBALLS\[1\] points at a missing file/,
      );
      assert.doesNotMatch(
        offlineVanished.stderr,
        /Could not read/,
        'a tarball vanished after the gate must be named by the re-check, not by npm',
      );
      assertNoStagingLeft('a vanished tarball must not leave staging behind');
    } finally {
      fs.writeFileSync(vanishedTarball, tarballBytes);
    }
  }

  // A temp directory that cannot hold the install directory must surface its
  // own error: the cleanup must not mask it behind a TypeError about a
  // directory that was never created. (Windows ignores TMPDIR.)
  if (process.platform !== 'win32') {
    const tmpdirBlocker = path.join(directory, 'not-a-directory');
    fs.writeFileSync(tmpdirBlocker, '');
    try {
      const tmpdirBlocked = spawnSync(process.execPath, [testScript], {
        encoding: 'utf8',
        env: { ...offlineArgs().env, TMPDIR: tmpdirBlocker },
      });
      assert.equal(tmpdirBlocked.status, 1, tmpdirBlocked.stderr);
      assert.match(tmpdirBlocked.stderr, /ENOTDIR|ENOENT/);
      assert.doesNotMatch(tmpdirBlocked.stderr, /ERR_INVALID_ARG_TYPE/);
    } finally {
      fs.rmSync(tmpdirBlocker, { force: true });
    }
  }

  // The order of the tarball list does not matter.
  fs.rmSync(fetchLog, { force: true });
  const offlineReversed = spawnSync(process.execPath, [testScript], {
    encoding: 'utf8',
    env: {
      ...offlineBase,
      QWEN_DESKTOP_PTY_TARBALLS: [...stagedTarballs]
        .reverse()
        .join(path.delimiter),
    },
  });
  assert.equal(offlineReversed.status, 0, offlineReversed.stderr);
  assert.match(offlineReversed.stdout, /Using cached Node\.js runtime/);
  assert.equal(fs.existsSync(fetchLog), false);
}
