/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bundles/copies the Qwen Code CLI into the SDK package dist/ so consumers
 * don't need a separate CLI install.
 *
 * This is intentionally NOT part of the SDK "build" step; it is a packaging
 * concern (run via npm lifecycle hooks like prepack/prepublishOnly).
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
} from '../../../scripts/release-packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const defaultSdkRoot = join(__dirname, '..');
const defaultRepoRoot = join(defaultSdkRoot, '..', '..');

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...opts,
  });
  if (res.error) throw res.error;
  if (typeof res.status === 'number' && res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${args.map((a) => JSON.stringify(a)).join(' ')}`,
    );
  }
}

function ensureRootBundle(repoRoot) {
  const rootDistDir = join(repoRoot, 'dist');
  const rootCliJs = join(rootDistDir, 'cli.js');
  if (existsSync(rootCliJs)) return;

  console.log(
    '[sdk prepack] Root CLI bundle missing; running `npm run bundle`',
  );
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  run(npm, ['run', 'bundle'], { cwd: repoRoot });
}

function copyOptionalDir(source, destination, label) {
  if (existsSync(source)) {
    cpSync(source, destination, { recursive: true });
    console.log(`[sdk prepack] ✓ ${label}/ copied`);
  }
}

export function bundleCli({
  repoRoot = defaultRepoRoot,
  sdkRoot = defaultSdkRoot,
} = {}) {
  ensureRootBundle(repoRoot);

  const rootDistDir = join(repoRoot, 'dist');
  const rootCliJs = join(rootDistDir, 'cli.js');
  const cliDistDir = join(sdkRoot, 'dist', 'cli');

  if (!existsSync(join(sdkRoot, 'dist'))) {
    throw new Error(
      '[sdk prepack] SDK dist/ not found. Run `npm run build` in packages/sdk-typescript first.',
    );
  }

  rmSync(cliDistDir, { recursive: true, force: true });
  mkdirSync(cliDistDir, { recursive: true });

  console.log('[sdk prepack] Copying CLI bundle into SDK dist/...');
  cpSync(rootCliJs, join(cliDistDir, 'cli.js'));

  copyOptionalDir(
    join(rootDistDir, 'chunks'),
    join(cliDistDir, 'chunks'),
    'chunks',
  );
  copyOptionalDir(
    join(rootDistDir, 'vendor'),
    join(cliDistDir, 'vendor'),
    'vendor',
  );
  copyOptionalDir(
    join(rootDistDir, 'locales'),
    join(cliDistDir, 'locales'),
    'locales',
  );

  ensureNativeVendorBinaries(repoRoot, cliDistDir);

  console.log('[sdk prepack] CLI bundle copied successfully');
}

function ensureNativeVendorBinaries(repoRoot, cliDistDir) {
  // `npm run build:sandbox` and `npm run prepare:package` strip split native
  // tools out of root dist/vendor/ into dist-native/<id>/vendor/. Restore all
  // required platform binaries from dist-native or packages/core/vendor so the
  // SDK tarball remains self-contained across every release path.
  const cliVendorDir = join(cliDistDir, 'vendor');
  for (const { tool } of NATIVE_VENDOR_TOOLS) {
    rmSync(join(cliVendorDir, tool, 'src'), { recursive: true, force: true });
  }

  for (const spec of NATIVE_PLATFORM_SPECS) {
    const candidateVendorRoots = [
      join(repoRoot, 'dist-native', spec.id, 'vendor'),
      join(repoRoot, 'packages', 'core', 'vendor'),
    ];
    for (const { tool, binaryName, extraFiles } of NATIVE_VENDOR_TOOLS) {
      const leaf = binaryName(spec.os);
      const destBinary = join(cliVendorDir, tool, spec.vendorDir, leaf);
      if (!existsSync(destBinary)) {
        const sourceVendorRoot = candidateVendorRoots.find((candidate) =>
          existsSync(join(candidate, tool, spec.vendorDir, leaf)),
        );
        if (sourceVendorRoot) {
          mkdirSync(dirname(destBinary), { recursive: true });
          copyFileSync(
            join(sourceVendorRoot, tool, spec.vendorDir, leaf),
            destBinary,
          );
          for (const extra of extraFiles) {
            const srcExtra = join(sourceVendorRoot, tool, extra);
            if (existsSync(srcExtra)) {
              copyFileSync(srcExtra, join(cliVendorDir, tool, extra));
            }
          }
        } else if (spec.requiredTools.includes(tool)) {
          throw new Error(
            `[sdk prepack] Missing required native binary for ${spec.id}: vendor/${tool}/${spec.vendorDir}/${leaf}`,
          );
        }
      }
      if (
        existsSync(destBinary) &&
        spec.os !== 'win32' &&
        process.platform !== 'win32'
      ) {
        chmodSync(destBinary, 0o755);
      }
    }
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(__filename)
) {
  bundleCli();
}
