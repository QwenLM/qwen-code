/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Two agreements nothing else in the suite reads, all of which fail green.
//
// 1. `scripts/check-desktop-isolation.js` keeps a `nativePrefixes` list, and
//    the root workspace manifests keep a `!packages/*` negation per native
//    package. Those two lists are maintained by hand on opposite sides of the
//    same invariant, so a rename that moves one and not the other leaves the
//    guard matching nothing while it still prints "passed".
//    `packages/desktop-shell` -> `packages/desktop` is exactly that rename, and
//    `'packages/desktop'` had to be added to `nativePrefixes` by hand for the
//    guard to keep covering the package. Deleting the added line changes
//    neither the guard's output nor its exit code, so only this file notices.
//
// 2. The Desktop release gate must agree on the crate directory across its
//    presence guard, cache and working directories, and retain release tests.
//
// The npm/pnpm mirror of the negation list is already pinned by
// `package-scripts.test.js` ("mirrors the npm workspace boundaries in
// pnpm-workspace.yaml"), so these tests read `package.json` only.

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');

// The script runs `npm query` and calls `process.exit` at import time, so it
// cannot be imported for its list; parse the literal instead. Line comments are
// stripped first so prose inside the array cannot contribute an entry.
function nativePrefixesFromSource(source) {
  const array = /const nativePrefixes = \[([\s\S]*?)\n\];/u.exec(source);
  if (!array) {
    throw new Error(
      'scripts/check-desktop-isolation.js no longer declares `const nativePrefixes = [...]`; update this parser.',
    );
  }
  return [...array[1].replace(/\/\/[^\n]*/gu, '').matchAll(/'([^']+)'/gu)].map(
    (match) => match[1],
  );
}

// A hand-copied duplicate of the rule `isNativeLocation` implements in
// `scripts/check-desktop-isolation.js`, used below to check the prefix *data*.
// Only the array literal is read back from the script, not the rule, so a
// change to the script's rule does not fail here -- update this copy by hand.
const isNativeLocation = (location, prefixes) =>
  prefixes.some(
    (prefix) => location === prefix || location.startsWith(`${prefix}/`),
  );

const nativePrefixes = nativePrefixesFromSource(
  read('scripts', 'check-desktop-isolation.js'),
);
const npmNegations = JSON.parse(read('package.json'))
  .workspaces.filter(
    (entry) => typeof entry === 'string' && entry.startsWith('!'),
  )
  .map((entry) => entry.slice(1));

const ci = parseYaml(read('.github', 'workflows', 'ci.yml'));
const desktop = parseYaml(
  read('.github', 'workflows', 'desktop-packaging-check.yml'),
);
const release = parseYaml(read('.github', 'workflows', 'desktop-release.yml'));
const desktopJob = release.jobs.desktop_shell;
const stepNamed = (name) =>
  desktopJob.steps.find((step) => step.name === name) ??
  desktopJob.steps.find((step) => String(step.uses ?? '').includes(name));

it('applies the linuxdeploy exclusions on both AppImage release legs', () => {
  const { steps, strategy } = release.jobs.build;
  const command = steps.find(
    (step) => step.name === 'Build desktop installers',
  ).run;
  const appImageLegs = strategy.matrix.include.filter((leg) =>
    leg.tauri_args.includes('--bundles appimage,deb'),
  );

  expect(appImageLegs.map((leg) => leg.rust_target)).toEqual([
    'x86_64-unknown-linux-gnu',
    'aarch64-unknown-linux-gnu',
  ]);
  expect(
    strategy.matrix.include.filter(
      (leg) => leg.os.startsWith('ubuntu') && leg.rpm === 'false',
    ),
  ).toEqual(appImageLegs);
  expect(command).toContain(
    `if [ "$RUNNER_OS" = 'Linux' ] && [ '\${{ matrix.rpm }}' = 'false' ]; then\n` +
      '  bash scripts/run-appimage-build.sh npm run tauri -- build "${args[@]}"',
  );
});

describe('desktop rpm build-root dependencies', () => {
  it('checks a versioned EPEL release before installing it', () => {
    const install = release.jobs.build.steps.find(
      (step) => step.name === 'Install rpm build-root dependencies',
    );
    const source = install.run;
    const download = source.match(/curl[^\n]+ '(https:\/\/[^']+)'/);
    expect(download).not.toBeNull();
    // Re-derive both literals from the real RPM (`sha256sum <rpm>`) whenever
    // the versioned filename moves; nothing offline can prove they agree.
    expect(download[1]).toBe(
      'https://dl.fedoraproject.org/pub/epel/10/Everything/x86_64/Packages/e/epel-release-10-9.el10_3.noarch.rpm',
    );
    expect(source).toContain(
      'f567aa5c3cde55f579ba5c41c79df97da692a391efddd14b123a4eec0824fbc0',
    );
    const filename = new URL(download[1]).pathname.split('/').pop();
    expect(source).toContain(`epel_rpm="$RUNNER_TEMP/${filename}"`);
    expect(source).toMatch(
      /echo '[0-9a-f]{64} {2}'"\$epel_rpm" \| sha256sum -c -/,
    );
    expect(source).toContain('set -euo pipefail');
    expect(source.indexOf('sha256sum -c -')).toBeGreaterThan(
      source.indexOf('curl '),
    );
    expect(source.indexOf('dnf install -y "$epel_rpm"')).toBeGreaterThan(
      source.indexOf('sha256sum -c -'),
    );
  });

  it('pins the RHEL 10 build root to the clean-container image', () => {
    const buildLeg = release.jobs.build.strategy.matrix.include.find(
      (leg) => leg.artifact_suffix === 'linux-x64-rpm-rhel10',
    );
    const verifyLeg =
      release.jobs.verify_rpm_install.strategy.matrix.include.find(
        (leg) => leg.artifact === 'desktop-linux-x64-rpm-rhel10',
      );
    expect(buildLeg).toBeDefined();
    expect(verifyLeg).toBeDefined();
    // The build root and the clean-container install image are the same CentOS
    // Stream 10 snapshot; the Fedora pair intentionally differs, so only this
    // leg must agree. A partial re-pin that edits one site only would build and
    // install-test against different digests while the suite stays green.
    expect(buildLeg.container).toBe(verifyLeg.image);
  });

  it('keeps the smoke runnable on rpm roots without Xvfb', () => {
    const install = release.jobs.build.steps.find(
      (step) => step.name === 'Install rpm build-root dependencies',
    );
    // The display server a leg can install is a matrix property: EPEL, which
    // supplies weston, is only enabled on the leg that has no Xvfb.
    const displays = Object.fromEntries(
      release.jobs.build.strategy.matrix.include.map((leg) => [
        leg.name,
        leg.display,
      ]),
    );
    expect(displays['Linux x64 (rpm, Fedora 44)']).toBe('xvfb');
    expect(displays['Linux x64 (rpm, RHEL 10)']).toBe('weston');

    // Fedora 44 ships weston from its own updates repo, so "weston ⇒ EPEL" is
    // not the rule; the rule is that a non-Fedora root taking the weston arm
    // has the EPEL bootstrap above enabled. Read the coupling from the matrix
    // so a new leg with `display: 'weston'` and `epel: 'false'` turns this red
    // instead of dying at `dnf install` in a release run.
    const containerLegs = release.jobs.build.strategy.matrix.include.filter(
      (leg) => leg.container,
    );
    expect(containerLegs.length).toBeGreaterThan(0);
    for (const leg of containerLegs) {
      expect(['xvfb', 'weston']).toContain(leg.display);
      if (
        leg.display !== 'xvfb' &&
        !String(leg.artifact_suffix).includes('fedora')
      ) {
        expect(leg.epel).toBe('true');
      }
    }

    // Bound the shared package list by the arm switch that follows it, not by
    // a prose comment: rewording the comment must not move the bound.
    const switchAt = install.run.indexOf("case '${{ matrix.display }}' in");
    expect(switchAt).toBeGreaterThan(-1);
    const sharedInstalls = install.run
      .slice(0, switchAt)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(sharedInstalls).not.toContain('Xvfb');
    // Each arm is bounded by its own pattern and terminating `;;`, so another
    // `case`/`if` above cannot re-point the slice.
    const installArm = (pattern) => {
      const start = install.run.indexOf(`\n  ${pattern})`, switchAt);
      expect(start).toBeGreaterThan(switchAt);
      const end = install.run.indexOf(';;', start);
      expect(end).toBeGreaterThan(start);
      return install.run.slice(start, end);
    };
    const xvfbArm = installArm('xvfb');
    const westonArm = installArm('weston');
    expect(xvfbArm).toContain('xorg-x11-server-Xvfb');
    expect(xvfbArm).not.toContain('weston');
    expect(westonArm).toContain('weston xorg-x11-server-Xwayland');
    expect(westonArm).not.toContain('xorg-x11-server-Xvfb');
    // An unrecognised `matrix.display` must fail closed: defaulting it to the
    // weston arm installs packages the root may have no repository for.
    const fallbackArm = installArm('*');
    expect(fallbackArm).toContain('exit 1');

    const smoke = release.jobs.build.steps.find(
      (step) =>
        step.name === 'Smoke packaged application' &&
        String(step.if).includes("runner.os == 'Linux'"),
    );
    expect(smoke.run).toContain('command -v xvfb-run');
    expect(smoke.run).not.toContain('GDK_BACKEND=dummy');
    // Both arms must run the same smoke under the step's own -e -u -o pipefail;
    // a function shipped through `declare -f` into a child shell drops them.
    expect(smoke.run).not.toContain('declare -f');
    expect(
      smoke.run.match(/npm run smoke:packaged -- "\$executable"/gu),
    ).toHaveLength(2);

    // The compositor socket the step exports has to be the one weston opens,
    // and the export has to precede the launch: Xwayland reads its own
    // environment at startup.
    const socket = /--socket=(\S+)/u.exec(smoke.run)?.[1];
    expect(socket).toBeTruthy();
    // Without this flag weston finds no DRM device in the container and the
    // leg dies in a release run, where nothing else reads this step.
    expect(smoke.run).toContain(
      `weston --backend=headless-backend.so --socket=${socket}`,
    );
    expect(smoke.run).toContain('XDG_RUNTIME_DIR');
    const waylandExport = `export WAYLAND_DISPLAY=${socket}`;
    expect(smoke.run).toContain(waylandExport);
    expect(smoke.run.indexOf(waylandExport)).toBeLessThan(
      smoke.run.indexOf('Xwayland :'),
    );

    // Xwayland must not start before its compositor exists, so the weston
    // readiness wait has to sit between the two launches.
    const westonWait = `wait_for_socket "$XDG_RUNTIME_DIR/${socket}" weston`;
    expect(smoke.run).toContain(westonWait);
    expect(smoke.run.indexOf(westonWait)).toBeGreaterThan(
      smoke.run.indexOf('weston_pid=$!'),
    );
    expect(smoke.run.indexOf(westonWait)).toBeLessThan(
      smoke.run.indexOf('Xwayland :'),
    );

    // Both daemons have to be reaped, or the runner hangs on the sockets.
    expect(smoke.run).toContain("trap 'kill ${xwayland_pid:-} $weston_pid");

    // A timed-out wait must fail the step: `[ -S ... ] && break` is exempt
    // from `set -e`, so a helper that only prints would blame the app.
    const helper = /wait_for_socket\(\) \{([\s\S]*?)\n\}/u.exec(smoke.run);
    expect(helper).not.toBeNull();
    expect(helper[1]).toContain('return 1');

    // The display Xwayland serves, the socket the step waits on and the
    // DISPLAY the app receives must all name the same number.
    const display = /Xwayland :(\d+)/u.exec(smoke.run)?.[1];
    expect(display).toBeTruthy();
    expect(smoke.run).toContain(`wait_for_socket /tmp/.X11-unix/X${display}`);
    const displayExport = `export DISPLAY=:${display}`;
    expect(smoke.run).toContain(displayExport);
    expect(smoke.run.indexOf(displayExport)).toBeGreaterThan(
      smoke.run.indexOf('Xwayland :'),
    );

    // With both displays exported GTK3 prefers Wayland, which would leave the
    // X11 bridge above unused; the app has to be pinned to it.
    expect(smoke.run.indexOf('export GDK_BACKEND=x11')).toBeGreaterThan(
      smoke.run.indexOf('Xwayland :'),
    );
  });
});

describe('desktop isolation guard — nativePrefixes coverage', () => {
  it('matches every negated native workspace entry', () => {
    expect(npmNegations.length).toBeGreaterThan(0);
    for (const location of npmNegations) {
      expect(
        isNativeLocation(location, nativePrefixes),
        `package.json negates !${location}, but no nativePrefixes entry matches it under the script's rule, so check-desktop-isolation.js would not recognise the package if it re-entered the workspace set. nativePrefixes: ${JSON.stringify(nativePrefixes)}`,
      ).toBe(true);
    }
  });

  it('negates every native prefix that exists on disk', () => {
    // Keyed on the manifest, not the directory: `packages/*` only makes a
    // directory a workspace member if it holds a package.json, while ignored
    // build residue (node_modules, src-tauri/target) survives a branch switch
    // under a path that is no longer a package at all.
    const onDisk = nativePrefixes.filter((prefix) =>
      existsSync(join(root, prefix, 'package.json')),
    );
    // Without this the test would also pass on a tree where the package moved
    // and no prefix resolved at all.
    expect(onDisk).toContain('packages/desktop');
    for (const prefix of onDisk) {
      expect(
        npmNegations,
        `${prefix} holds a package.json but the root manifest does not negate it, so \`packages/*\` pulls it into the root npm workspace set.`,
      ).toContain(prefix);
    }
  });

  it('keeps the pre-rename tripwire, which has no negation to mirror', () => {
    // Recorded intent: docs/design/9152-architecture-invariant-classification.md
    // ("fails if `packages/desktop` or `packages/desktop-shell` re-enters the
    // root npm workspace set"). The coverage assertions above are deliberately
    // superset-shaped so this entry, which nothing negates, stays legal.
    expect(nativePrefixes).toContain('packages/desktop-shell');
    // The manifest, not the directory: ignored build residue under the old
    // path survives a branch switch and is not the re-entry this pins.
    expect(
      existsSync(join(root, 'packages', 'desktop-shell', 'package.json')),
      'packages/desktop-shell holds a package.json again, so `packages/*` pulls the pre-rename path back into the root npm workspace set.',
    ).toBe(false);
  });
});

describe('desktop rpm clean-container installation', () => {
  const verify = release.jobs.verify_rpm_install;
  const script = read('.github', 'scripts', 'verify-desktop-rpm.sh');
  const install = verify.steps.find((step) =>
    step.name?.startsWith('Install the published RPM in a clean'),
  );

  it('checks the release key and requires a package signature before installing a signed RPM', () => {
    expect(install.env.RPM_PUBLIC_KEY).toBe(
      '${{ needs.prepare.outputs.rpm_public_key }}',
    );
    expect(install.run).toContain(
      'base64 --decode | cmp - rpm/RPM-GPG-KEY-Qwen-Code',
    );
    const checks = [
      'set -euo pipefail',
      'cd "$1"',
      'rpms=(./*.rpm)',
      '[ "${#rpms[@]}" -ne 1 ]',
      'if [ "$3" = true ] && [ ! -f RPM-GPG-KEY-Qwen-Code ]; then',
      'rpmkeys --dbpath "$keydb" --import RPM-GPG-KEY-Qwen-Code',
      'rpmkeys --dbpath "$keydb" --define "_pkgverify_level all" --checksig ./*.rpm',
      'rpmkeys --import RPM-GPG-KEY-Qwen-Code',
      '--setopt=localpkg_gpgcheck=1 ./*.rpm',
    ];
    let previous = -1;
    for (const check of checks) {
      const index = script.indexOf(check);
      expect(index, check).toBeGreaterThan(previous);
      previous = index;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects invalid signed RPM inputs before DNF can install',
    () => {
      const probe = `
        set -eu
        fixture="$(mktemp -d)"
        trap 'rm -rf "$fixture"' EXIT
        export TMPDIR="$fixture"
        for file in "$@"; do touch "$fixture/$file"; done
        rpmkeys() { [[ "$*" != *--checksig* ]] || return "$SIGNATURE_STATUS"; }
        dnf() { echo "dnf $*"; exit 0; }
        set -- "$fixture" fedora44 true
        ${script}
      `;
      const key = 'RPM-GPG-KEY-Qwen-Code';
      const rpm = 'desktop.rpm';
      const run = (files, signature = 0) =>
        spawnSync('bash', ['-c', probe, '--', ...files], {
          encoding: 'utf8',
          env: { SIGNATURE_STATUS: String(signature) },
        });
      const signed = run([key, rpm]);
      expect(signed.status).toBe(0);
      expect(signed.stdout).toContain(
        '--setopt=localpkg_gpgcheck=1 ./desktop.rpm',
      );
      for (const result of [
        run([key, rpm], 1),
        run([rpm]),
        run([key]),
        run([key, rpm, 'other.rpm']),
      ]) {
        expect(result.status).toBe(1);
        expect(result.stdout).not.toContain('dnf ');
      }
    },
  );

  it('runs the same clean images locally in signed verification without downloading installers', () => {
    const verifyStep = release.jobs.build.steps.find(
      (step) => step.uses === './.github/actions/verify-desktop-rpm',
    );
    expect(verifyStep?.if).toBe("inputs.verify_only && matrix.rpm == 'true'");
    expect(verifyStep.with.target).toBe('${{ matrix.artifact_suffix }}');
    const action = parseYaml(
      read('.github', 'actions', 'verify-desktop-rpm', 'action.yml'),
    );
    expect(action.runs.using).toBe('composite');
    for (const { root, image, artifact } of verify.strategy.matrix.include) {
      const step = action.runs.steps.find(
        (candidate) => candidate.uses === `docker://${image}`,
      );
      expect(step?.if).toBe(
        `inputs.target == '${artifact.slice('desktop-'.length)}'`,
      );
      expect(step.with).toEqual({
        entrypoint: '/bin/bash',
        args: `.github/scripts/verify-desktop-rpm.sh rpm ${root} true`,
      });
    }
  });

  it('installs each delivered RPM in a clean target-distro container before publishing', () => {
    expect(verify.needs).toEqual(['prepare', 'build_dry_run', 'build']);
    expect(verify.if).toContain('!inputs.verify_only');
    expect(verify.if).toContain("github.repository == 'QwenLM/qwen-code'");
    expect(verify.if).toContain(
      "needs.prepare.outputs.already_published != 'true'",
    );
    expect(verify.if).toContain(
      "needs.build_dry_run.result == 'success' && needs.build.result == 'skipped'",
    );
    expect(verify.if).toContain(
      "needs.build.result == 'success' && needs.build_dry_run.result == 'skipped'",
    );
    expect(verify['runs-on']).toBe('ubuntu-latest');
    expect(release.jobs.publish.needs).toContain('verify_rpm_install');

    expect(verify.strategy.matrix.include).toEqual([
      {
        target: 'Fedora 45',
        artifact: 'desktop-linux-x64-rpm-fedora44',
        image:
          'ghcr.io/qwenlm/qwen-code-mirror/fedora@sha256:53d138f25f6738257c78553d51369b662efc0e0eb1cd1556a2fe0ad5a115be88',
        root: 'fedora44',
      },
      {
        target: 'CentOS Stream 10',
        artifact: 'desktop-linux-x64-rpm-rhel10',
        // The stream10 digest is renewed automatically; the build-root parity
        // and composite-action parity tests pin all three sites to the same
        // digest without requiring every renewal PR to churn this test file.
        image: expect.stringMatching(
          /^quay\.io\/centos\/centos@sha256:[0-9a-f]{64}$/,
        ),
        root: 'rhel10',
      },
    ]);
    const checkout = verify.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    expect(checkout.with.ref).toBe('${{ github.workflow_sha }}');
    const download = verify.steps.find((step) =>
      step.uses?.startsWith('actions/download-artifact@'),
    );
    expect(download.with).toEqual({
      name: '${{ matrix.artifact }}',
      path: 'rpm',
    });

    expect(install.run).toContain('docker run --rm -i');
    expect(install.run).toContain('--volume "$PWD/rpm:/rpms:ro"');
    expect(install.run).toContain("'${{ matrix.image }}'");
    expect(install.run).toContain(
      "bash -s -- /rpms '${{ matrix.root }}' '${{ github.event_name == 'release' || inputs.dry_run == false }}'",
    );
    expect(install.run).toContain('< .github/scripts/verify-desktop-rpm.sh');
    expect(script).toContain('if [ "$2" = rhel10 ]; then');
    expect(script).toContain(
      'https://dl.fedoraproject.org/pub/epel/10/Everything/x86_64/Packages/e/epel-release-10-9.el10_3.noarch.rpm',
    );
    expect(script).toContain(
      'f567aa5c3cde55f579ba5c41c79df97da692a391efddd14b123a4eec0824fbc0',
    );
    expect(script).toContain(
      'echo "$epel_sha256  /tmp/epel-release.rpm" | sha256sum -c -',
    );
    expect(script).toContain('dnf config-manager --set-enabled crb');
    expect(script).toContain(
      'dnf install -y --setopt=install_weak_deps=False ./*.rpm',
    );
    expect(script).toContain('rpm -q qwen-code-desktop');
    expect(script).toContain('test -x /usr/bin/qwen-code-desktop');
    expect(script).toContain(
      'ldd_output="$(ldd /usr/bin/qwen-code-desktop 2>&1)" || { echo "::error::$ldd_output"; exit 1; }',
    );
    expect(script).toContain(`grep -q 'not found' <<< "$ldd_output"`);
  });
});

describe('desktop_shell CI job — the crate path agrees with itself', () => {
  const filterStep = desktopJob.steps.find((step) => step.id === 'filter');
  const filterRun = String(filterStep?.run ?? '');

  it('fails when the release commit does not contain the desktop crate', () => {
    const guardBody =
      /! -f \S+\/src-tauri\/Cargo\.toml \]\]; then\n([\s\S]*?)\n[ \t]*fi/u.exec(
        filterRun,
      )?.[1];
    expect(
      guardBody,
      'the Cargo.toml guard lost its `if ...; then ... fi` body',
    ).toBeDefined();
    expect(
      guardBody,
      'a release commit without the desktop crate must fail the gate',
    ).toMatch(/^\s*exit 1\s*$/mu);
  });

  it('names one existing crate directory in every step', () => {
    const guardPath = /! -f (\S+)\/src-tauri\/Cargo\.toml/u.exec(
      filterRun,
    )?.[1];
    // The error names the crate's src-tauri, not the package directory.
    const noticePath = /::error::(\S+) is absent from the release commit/u
      .exec(filterRun)?.[1]
      .replace(/\/src-tauri$/u, '');

    const rustCache = stepNamed('Swatinem/rust-cache');
    const cacheRoot = /^(.+?)\/src-tauri -> /u.exec(
      String(rustCache?.with?.workspaces ?? ''),
    )?.[1];

    const workingDirs = desktopJob.steps
      .map((step) => step['working-directory'])
      .filter((value) => value !== undefined)
      .map(String);

    const sites = {
      'Cargo.toml guard': guardPath,
      'guard ::error::': noticePath,
      'rust-cache workspaces': cacheRoot,
      ...Object.fromEntries(
        workingDirs.map((dir, index) => [`working-directory[${index}]`, dir]),
      ),
    };

    // Every site must resolve; an undefined one means the parser fell behind a
    // rewrite of the workflow, which must not read as agreement.
    for (const [site, value] of Object.entries(sites)) {
      expect(
        value,
        `could not read the crate directory out of ${site}`,
      ).toBeDefined();
    }
    expect(
      new Set(Object.values(sites)).size,
      JSON.stringify(sites, null, 2),
    ).toBe(1);

    const crateDir = sites['Cargo.toml guard'];
    expect(
      existsSync(join(root, crateDir, 'src-tauri', 'Cargo.toml')),
      `${crateDir}/src-tauri/Cargo.toml does not exist, so the release gate cannot test the desktop crate.`,
    ).toBe(true);
  });

  it('runs daily or manually without registering PR desktop jobs', () => {
    expect(ci.jobs.desktop_shell).toBeUndefined();
    expect(desktop.jobs.desktop_shell).toBeUndefined();
    expect(desktop.jobs.package.uses).toBe(
      './.github/workflows/desktop-release.yml',
    );
    expect(desktop.jobs.package.with.dry_run).toBe(true);
    expect(Object.keys(desktop.on).sort()).toEqual([
      'schedule',
      'workflow_dispatch',
    ]);
    expect(desktop.on.schedule).toEqual([{ cron: '0 16 * * *' }]);
    expect(desktopJob.defaults.run.shell).toBe('bash');
  });

  it('gates publication on parallel checks of the same release commit', () => {
    expect(desktopJob.needs).toBe('prepare');
    expect(desktopJob.if).toBe(
      "${{ needs.prepare.outputs.already_published != 'true' }}",
    );
    expect(desktopJob.strategy.matrix.os).toEqual([
      'ubuntu-22.04',
      'windows-2022',
      'macos-latest',
    ]);
    expect(desktopJob['continue-on-error']).toBeUndefined();
    expect(release.jobs.build_runtime.needs).toBe('prepare');
    expect(release.jobs.build_dry_run.needs).toEqual([
      'prepare',
      'build_runtime',
    ]);
    expect(release.jobs.build.needs).toEqual([
      'prepare',
      'desktop_shell',
      'build_runtime',
    ]);
    expect(release.jobs.publish.needs).toEqual([
      'prepare',
      'desktop_shell',
      'build',
      'verify_rpm_install',
    ]);
    for (const name of [
      'desktop_shell',
      'build_runtime',
      'build_dry_run',
      'build',
    ]) {
      const checkout = release.jobs[name].steps.find((step) =>
        step.uses?.startsWith('actions/checkout@'),
      );
      expect(checkout.with.ref).toBe(
        '${{ needs.prepare.outputs.qwen_code_sha }}',
      );
    }
    const publishCheckout = release.jobs.publish.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    );
    expect(publishCheckout.with.ref).toBe('${{ github.workflow_sha }}');
    expect(publishCheckout.with['sparse-checkout']).toBe('/.github/scripts');
    expect(release.jobs.build_runtime.env.QWEN_CODE_COMMIT).toBe(
      '${{ needs.prepare.outputs.qwen_code_sha }}',
    );
    expect(release.jobs.build.env.QWEN_CODE_COMMIT).toBe(
      '${{ needs.prepare.outputs.qwen_code_sha }}',
    );
  });

  it('runs release tests whenever the desktop crate is present', () => {
    expect(filterRun).toMatch(/^changed=true$/mu);
    const lane = stepNamed('Run desktop release tests');
    expect(lane.run).toBe('node scripts/test-release.js');
    expect(lane.if).toBe(
      "${{ steps.filter.outputs.changed == 'true' && runner.os == 'Linux' }}",
    );
  });

  it('notarizes, staples, and verifies the macOS DMG after app signature verification and before artifact collection', () => {
    const { steps } = release.jobs.build;
    const verifyApp = steps.find(
      (step) => step.name === 'Verify macOS signature',
    );
    const notarizeDmg = steps.find(
      (step) => step.name === 'Notarize, staple, and verify macOS DMG',
    );
    const collect = steps.find((step) => step.name === 'Collect artifacts');
    expect(verifyApp).toBeDefined();
    expect(notarizeDmg).toBeDefined();
    expect(collect).toBeDefined();
    expect(notarizeDmg.if).toBe(verifyApp.if);
    expect(notarizeDmg.run).toContain('.github/scripts/notarize-macos-dmg.sh');
    expect(steps.indexOf(verifyApp)).toBeLessThan(steps.indexOf(notarizeDmg));
    expect(steps.indexOf(notarizeDmg)).toBeLessThan(steps.indexOf(collect));
  });

  it.runIf(process.platform !== 'win32')(
    'notarize-macos-dmg.sh submits, staples, and Gatekeeper-verifies the DMG and dumps the notary log on rejection',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'qwen-notarize-dmg-'));
      try {
        const binDir = join(work, 'bin');
        const dmgDir = join(work, 'dmg');
        const logFile = join(work, 'calls.log');
        const keyFile = join(work, 'AuthKey_TEST.p8');
        const dmgFile = join(dmgDir, 'Qwen Code Desktop_0.29.10_aarch64.dmg');
        mkdirSync(binDir, { recursive: true });
        mkdirSync(dmgDir, { recursive: true });
        writeFileSync(keyFile, 'FAKE-KEY');
        writeFileSync(dmgFile, 'FAKE-DMG');

        const stub = (name, body) => {
          const p = join(binDir, name);
          writeFileSync(p, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
          chmodSync(p, 0o755);
        };
        stub(
          'xcrun',
          `echo "xcrun $*" >> "$STUB_LOG"
if [ "$1" = "notarytool" ] && [ "$2" = "submit" ]; then
  printf '{"id":"sub-123","status":"%s"}\\n' "$STUB_STATUS"
  exit "\${STUB_SUBMIT_EXIT:-0}"
fi
if [ "$1" = "notarytool" ] && [ "$2" = "log" ]; then
  echo "notary-log-details-for-$3"
  exit 0
fi`,
        );
        stub('codesign', 'echo "codesign $*" >> "$STUB_LOG"');
        stub('spctl', 'echo "spctl $*" >> "$STUB_LOG"');

        const script = join(
          root,
          '.github',
          'scripts',
          'notarize-macos-dmg.sh',
        );
        const baseEnv = {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          APPLE_API_KEY_PATH: keyFile,
          APPLE_API_KEY: 'KEYID123',
          APPLE_API_ISSUER: 'ISSUER456',
          STUB_LOG: logFile,
        };

        const ok = spawnSync('bash', [script, dmgDir], {
          encoding: 'utf8',
          env: { ...baseEnv, STUB_STATUS: 'Accepted' },
        });
        expect(ok.status, ok.stderr).toBe(0);
        const okCalls = readFileSync(logFile, 'utf8').trim().split('\n');
        expect(okCalls).toEqual([
          `xcrun notarytool submit ${dmgFile} --key ${keyFile} --key-id KEYID123 --issuer ISSUER456 --wait --timeout 20m --output-format json`,
          `xcrun stapler staple ${dmgFile}`,
          `codesign --verify --strict --verbose=2 ${dmgFile}`,
          `xcrun stapler validate ${dmgFile}`,
          `spctl --assess --type open --context context:primary-signature --verbose=2 ${dmgFile}`,
        ]);

        writeFileSync(logFile, '');
        const bad = spawnSync('bash', [script, dmgDir], {
          encoding: 'utf8',
          env: { ...baseEnv, STUB_STATUS: 'Invalid' },
        });
        expect(bad.status).not.toBe(0);
        expect(bad.stderr).toContain('notary-log-details-for-sub-123');
        const badCalls = readFileSync(logFile, 'utf8').trim().split('\n');
        expect(badCalls.some((c) => c.startsWith('xcrun stapler staple'))).toBe(
          false,
        );
        expect(
          badCalls.some((c) => c.startsWith('xcrun notarytool log sub-123')),
        ).toBe(true);

        // `In Progress` is a documented status, and it contains a space: the
        // submission id must survive it or the fetched log names nothing.
        writeFileSync(logFile, '');
        const pending = spawnSync('bash', [script, dmgDir], {
          encoding: 'utf8',
          env: { ...baseEnv, STUB_STATUS: 'In Progress' },
        });
        expect(pending.status).not.toBe(0);
        expect(pending.stderr).toContain('status=In Progress, id=sub-123');
        const pendingCalls = readFileSync(logFile, 'utf8').trim().split('\n');
        expect(
          pendingCalls.some((c) =>
            c.startsWith('xcrun notarytool log sub-123'),
          ),
        ).toBe(true);

        writeFileSync(logFile, '');
        const submitFailed = spawnSync('bash', [script, dmgDir], {
          encoding: 'utf8',
          env: { ...baseEnv, STUB_STATUS: 'Accepted', STUB_SUBMIT_EXIT: '1' },
        });
        expect(submitFailed.status).not.toBe(0);
        const submitCalls = readFileSync(logFile, 'utf8').trim().split('\n');
        expect(
          submitCalls.some((c) => c.startsWith('xcrun stapler staple')),
        ).toBe(false);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  );

  it('uses a blobless checkout in prepare so self-hosted ECS runners do not time out fetching historical blobs', () => {
    const checkout = release.jobs.prepare.steps.find((step) =>
      String(step.uses ?? '').startsWith('actions/checkout@'),
    );
    expect(checkout).toBeDefined();
    expect(checkout.with).toMatchObject({
      'fetch-depth': 0,
      filter: 'blob:none',
    });
  });

  it('passes packages/desktop/scripts/test-release.js against desktop-release.yml', () => {
    const result = spawnSync(
      process.execPath,
      [join(root, 'packages/desktop/scripts/test-release.js')],
      {
        cwd: join(root, 'packages/desktop'),
        encoding: 'utf8',
      },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('Desktop release helper checks passed.');
  });
});
