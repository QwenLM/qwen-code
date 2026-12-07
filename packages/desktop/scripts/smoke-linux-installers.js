#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  verifyBundledNode,
  verifyBundledRipgrep,
  verifyRuntimeIntegrity,
} from './runtime-smoke-checks.js';

// AppImage's excludelist: these are supplied by the AppImage runtime or the
// host's graphics/C++ runtime. Bundling them conflicts with the host drivers
// or its glibc and C++ ABI. Keep this list in sync with the upstream file.
// https://github.com/AppImageCommunity/pkg2appimage/blob/master/excludelist
const APPIMAGE_HOST_LIBRARIES = new Set([
  'ld-linux-aarch64.so.1',
  'ld-linux-x86-64.so.2',
  'ld-linux.so.2',
  'libBrokenLocale.so.1',
  'libEGL.so.1',
  'libGL.so.1',
  'libGLdispatch.so.0',
  'libGLX.so.0',
  'libICE.so.6',
  'libOpenGL.so.0',
  'libSM.so.6',
  'libX11-xcb.so.1',
  'libX11.so.6',
  'libanl.so.1',
  'libasound.so.2',
  'libc.so.6',
  'libcidn.so.1',
  'libcom_err.so.2',
  'libdl.so.2',
  'libdrm.so.2',
  'libexpat.so.1',
  'libfontconfig.so.1',
  'libfreetype.so.6',
  'libfribidi.so.0',
  'libgbm.so.1',
  'libgcc_s.so.1',
  'libglapi.so.0',
  'libgmp.so.10',
  'libgpg-error.so.0',
  'libharfbuzz.so.0',
  'libjack.so.0',
  'libm.so.6',
  'libmvec.so.1',
  'libnss_compat.so.2',
  'libnss_dns.so.2',
  'libnss_files.so.2',
  'libnss_hesiod.so.2',
  'libnss_nis.so.2',
  'libnss_nisplus.so.2',
  'libpipewire-0.3.so.0',
  'libpthread.so.0',
  'libresolv.so.2',
  'librt.so.1',
  'libstdc++.so.6',
  'libthread_db.so.1',
  'libusb-1.0.so.0',
  'libutil.so.1',
  'libuuid.so.1',
  'libwayland-client.so.0',
  'libxcb.so.1',
  'libxcb-dri2.so.0',
  'libxcb-dri3.so.0',
  'libz.so.1',
]);

// The rest of the wayland family. Upstream does not exclude these, but they
// share libwayland-client's versioning: a library built against the host's
// newer client rejects these older copies. #18486 verified that dropping all
// four renders, so the host supplies the siblings too.
const HOST_PROVIDED_SONAMES = new Set([
  'libwayland-cursor.so.0',
  'libwayland-egl.so.1',
  'libwayland-server.so.0',
]);

// Both closure rules below read this union: a copy in the image shadows the
// host library, and a dependency nothing supplies may come from the host.
const HOST_BASELINE_SONAMES = new Set([
  ...APPIMAGE_HOST_LIBRARIES,
  ...HOST_PROVIDED_SONAMES,
]);

export function findLinuxInstallers(
  bundleRoot,
  required = ['appImage', 'deb'],
) {
  const files = walkFiles(bundleRoot);
  const matchers = {
    appImage: ['AppImage', (file) => file.endsWith('.AppImage')],
    deb: ['deb', (file) => file.endsWith('.deb')],
    rpm: ['rpm', (file) => file.endsWith('.rpm')],
  };
  return Object.fromEntries(
    required.map((kind) => {
      const [label, matches] = matchers[kind];
      return [kind, only(files.filter(matches), label)];
    }),
  );
}

export function parseInstallerArgs(argv) {
  // The default keeps the existing guarantee: an AppImage/deb leg must ship
  // both. An rpm leg ships one artifact, so it asks for exactly that.
  const required = [];
  let expectGlibc = '';
  let bundleRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const argument = argv[i];
    if (argument === '--require') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new Error('--require needs a comma-separated installer list');
      }
      const names = value.split(',').map((name) => name.trim());
      if (names.some((name) => !['appImage', 'deb', 'rpm'].includes(name))) {
        throw new Error(
          `--require accepts appImage, deb, and rpm; got '${value}'`,
        );
      }
      required.push(...names);
    } else if (argument === '--expect-glibc') {
      const value = argv[++i];
      if (!value || value.startsWith('--') || !/^\d+\.\d+$/.test(value)) {
        throw new Error('--expect-glibc needs a version such as 2.43');
      }
      expectGlibc = value;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown installer smoke option: ${argument}`);
    } else if (bundleRoot) {
      throw new Error(
        `Expected one bundle root, got '${bundleRoot}' and '${argument}'`,
      );
    } else {
      bundleRoot = argument;
    }
  }
  const selected = required.length ? required : ['appImage', 'deb'];
  if (selected.includes('rpm') && !expectGlibc) {
    throw new Error('RPM smoke checks require --expect-glibc');
  }
  if (!selected.includes('rpm') && expectGlibc) {
    throw new Error('--expect-glibc is only valid with --require rpm');
  }
  return {
    bundleRoot,
    required: selected,
    expectGlibc,
  };
}

export function findRuntimeRoot(extractedRoot) {
  const manifests = walkFiles(extractedRoot).filter((file) =>
    file.endsWith(path.join('runtime', 'qwen-code', 'manifest.json')),
  );
  const manifest = only(manifests, 'bundled runtime manifest');
  return path.dirname(manifest);
}

function only(matches, description) {
  if (matches.length !== 1) {
    throw new Error(
      `Expected one ${description}, found ${matches.length}: ${matches.join(', ')}`,
    );
  }
  return matches[0];
}

function walkFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory() ? walkFiles(absolute) : [absolute];
  });
}

export function verifyExtractedRuntime(extractedRoot) {
  const runtimeRoot = findRuntimeRoot(extractedRoot);
  const manifest = verifyRuntimeIntegrity(runtimeRoot);
  verifyBundledRipgrep(runtimeRoot, manifest.target);
  verifyBundledNode(runtimeRoot);
}

export function verifyAppImageClosure(extractedRoot) {
  const files = walkFiles(extractedRoot);
  const bundled = new Set(files.map((file) => path.basename(file)));
  const elfFiles = files.filter(isElf);
  if (elfFiles.length === 0) {
    throw new Error('AppImage contains no ELF files');
  }
  // A bundled copy of a host-baseline library is as fatal as a missing one:
  // the bundle dir leads LD_LIBRARY_PATH, so it shadows the host's newer copy.
  // An old libwayland-client lacks wl_fixes_interface, which breaks dlopening
  // the host's libEGL_mesa.so.0 and leaves the window gray (mesa#11316).
  const shadowed = files
    .filter((file) => HOST_BASELINE_SONAMES.has(path.basename(file)))
    .map((file) => path.relative(extractedRoot, file))
    .sort();
  if (shadowed.length > 0) {
    // Include the packaging remedy here because the extraction tree is deleted.
    throw new Error(
      `AppImage must not bundle host-baseline libraries: ${shadowed.join(', ')}. ` +
        'Stop linuxdeploy from copying them at packaging time, e.g. ' +
        '`linuxdeploy --exclude-library=<soname>` or an equivalent in the ' +
        'AppImage build step.',
    );
  }
  const missing = new Set();
  for (const elf of elfFiles) {
    const result = spawnSync('readelf', ['-d', elf], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    });
    if (result.error || result.status !== 0) {
      throw new Error(
        `Failed to read dynamic dependencies for ${path.relative(extractedRoot, elf)}: ${result.error?.message ?? result.stderr}`,
      );
    }
    for (const [, soname] of result.stdout.matchAll(
      /\(NEEDED\).*\[([^\]]+)\]/g,
    )) {
      if (!bundled.has(soname) && !HOST_BASELINE_SONAMES.has(soname)) {
        missing.add(soname);
      }
    }
  }
  if (missing.size > 0) {
    throw new Error(
      `AppImage dependency closure is incomplete: ${[...missing].sort().join(', ')}`,
    );
  }
}

function isElf(file) {
  try {
    const buffer = Buffer.alloc(4);
    const fd = fs.openSync(file, 'r');
    try {
      return (
        fs.readSync(fd, buffer, 0, 4, 0) === 4 &&
        buffer.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function smokeInstaller(installer, type, expectGlibc = '') {
  const extractedRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), `qwen-desktop-${type}-smoke-`),
  );
  try {
    if (type === 'appimage') {
      execFileSync(installer, ['--appimage-extract'], {
        cwd: extractedRoot,
        env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' },
        stdio: 'inherit',
      });
    } else if (type === 'rpm') {
      execFileSync(
        'sh',
        [
          '-c',
          'rpm2cpio "$1" | cpio -idm --quiet',
          'smoke',
          path.resolve(installer),
        ],
        { cwd: extractedRoot, stdio: 'inherit' },
      );
    } else {
      execFileSync('dpkg-deb', ['--extract', installer, extractedRoot], {
        stdio: 'inherit',
      });
    }
    verifyExtractedRuntime(extractedRoot);
    if (type === 'rpm') verifyRpmDependencies(installer, expectGlibc);
    if (type === 'appimage') verifyAppImageClosure(extractedRoot);
  } finally {
    fs.rmSync(extractedRoot, { recursive: true, force: true });
  }
}

export function verifyRpmDependencies(
  installer,
  expectGlibc,
  run = (command, args) => execFileSync(command, args, { encoding: 'utf8' }),
) {
  const architecturals = run('rpm', ['-qp', '--qf', '%{ARCH}\n', installer])
    .trim()
    .split('\n')
    .filter(Boolean);
  if (architecturals.length === 0 || architecturals.includes('noarch')) {
    throw new Error('The Desktop rpm must declare a native architecture');
  }
  // `rpm -qp --requires` renders a literal requirement name and a parsed
  // versioned dependency identically (`glibc >= 2.43`), so the dependency
  // fields have to be read apart to tell the broken form from the real one.
  // Tauri hands every `bundle.linux.rpm.depends` string to rpm's
  // `Dependency::any`, which stores it verbatim as REQUIRENAME and leaves
  // REQUIREFLAGS and REQUIREVERSION empty; such a name provides nothing, so
  // the glibc floor has to be written as a symbol version instead.
  const dependencies = run('rpm', [
    '-qp',
    '--qf',
    '[%{REQUIRENAME}\t%{REQUIREFLAGS:depflags}\t%{REQUIREVERSION}\n]',
    installer,
  ])
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split('\t')[0])
    .filter((name) => !name.startsWith('rpmlib('));
  // A name carrying a comparison operator is never provided, an unqualified
  // soname is the verbatim `depends` form rpm's normal `()(64bit)`
  // qualification never applies to, and a bare `GLIBC_` symbol version is only
  // provided inside a `libc.so.6(...)` name; all three are the broken metadata
  // rejected here.
  const unprovidable = dependencies.filter(
    (name) =>
      /[\s<>=]/.test(name) ||
      /^GLIBC_/.test(name) ||
      /\.so(?:\.\d+)*$/.test(name),
  );
  if (unprovidable.length > 0) {
    throw new Error(
      `The Desktop rpm requires names no package provides: ${unprovidable.join(', ')}`,
    );
  }
  if (!dependencies.includes('libwebkit2gtk-4.1.so.0()(64bit)')) {
    throw new Error(
      'The Desktop rpm must require libwebkit2gtk-4.1.so.0()(64bit) from the distribution',
    );
  }
  const files = run('rpm', ['-qpl', installer])
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (files.some((file) => /(^|\/)libwebkit2gtk-4\.1\.so(?:\.|$)/.test(file))) {
    throw new Error('The Desktop rpm must not carry its own WebKitGTK library');
  }
  const glibcVersions = dependencies.flatMap((entry) => {
    const symbol = entry.match(
      /^libc\.so\.6\(GLIBC_(\d+\.\d+(?:\.\d+)?)\)\(64bit\)$/,
    )?.[1];
    return symbol ? [symbol] : [];
  });
  const requiredFloor = glibcVersions.sort(compareVersions).at(-1);
  if (!requiredFloor) {
    throw new Error('The Desktop rpm must declare a glibc requirement');
  }
  if (compareVersions(requiredFloor, expectGlibc) > 0) {
    throw new Error(
      `Expected the Desktop rpm to require glibc no newer than ${expectGlibc}, found ${requiredFloor}`,
    );
  }
}

function compareVersions(left, right) {
  return left.localeCompare(right, undefined, { numeric: true });
}

function main() {
  const { bundleRoot, required, expectGlibc } = parseInstallerArgs(
    process.argv.slice(2),
  );
  if (!bundleRoot) {
    throw new Error(
      'Usage: node scripts/smoke-linux-installers.js <bundle-root> [--require appImage,deb|rpm] [--expect-glibc VERSION]',
    );
  }
  const installers = findLinuxInstallers(path.resolve(bundleRoot), required);
  const kinds = {
    appimage: installers.appImage,
    deb: installers.deb,
    rpm: installers.rpm,
  };
  for (const [type, installer] of Object.entries(kinds)) {
    if (installer) smokeInstaller(installer, type, expectGlibc);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
