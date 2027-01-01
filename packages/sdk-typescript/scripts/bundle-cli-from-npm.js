#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bundles/copies the Qwen Code CLI from npm package into the SDK package dist/
 * so consumers don't need a separate CLI install.
 *
 * This script reads the CLI package path from CLI_PACKAGE_PATH environment variable
 * and copies the necessary files into the SDK dist/cli/ directory.
 */

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_NATIVE_PLATFORM_SPECS,
  NATIVE_VENDOR_TOOLS,
  nativeToolShipsAtVersion,
  selectNativePlatformSpecsForManifest,
} from '../../../scripts/release-packages.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const defaultSdkRoot = join(__dirname, '..');

function copyOptionalDir(source, destination, label) {
  if (existsSync(source)) {
    cpSync(source, destination, { recursive: true });
    console.log(`[sdk bundle] ✓ ${label}/ copied`);
  }
}

export function bundleCliFromNpm({
  cliDistDir = process.env.CLI_PACKAGE_PATH,
  sdkRoot = defaultSdkRoot,
} = {}) {
  if (!cliDistDir) {
    throw new Error(
      '[sdk bundle] CLI_PACKAGE_PATH environment variable is required. ' +
        'Please set it to the path where the CLI npm package was extracted.',
    );
  }

  const sdkCliDistDir = join(sdkRoot, 'dist', 'cli');

  // Verify CLI package exists
  if (!existsSync(cliDistDir)) {
    throw new Error(
      `[sdk bundle] CLI package not found at: ${cliDistDir}. ` +
        `Make sure the CLI package was downloaded and extracted correctly.`,
    );
  }

  // Verify SDK dist exists
  if (!existsSync(join(sdkRoot, 'dist'))) {
    throw new Error(
      '[sdk bundle] SDK dist/ not found. Run `npm run build` in packages/sdk-typescript first.',
    );
  }

  // Clean and create SDK CLI directory
  rmSync(sdkCliDistDir, { recursive: true, force: true });
  mkdirSync(sdkCliDistDir, { recursive: true });

  console.log('[sdk bundle] Copying CLI from npm package...');
  console.log(`[sdk bundle] Source: ${cliDistDir} (package root)`);
  console.log(`[sdk bundle] Destination: ${sdkCliDistDir}`);

  // Copy main CLI file
  const cliJsSource = join(cliDistDir, 'cli.js');
  if (!existsSync(cliJsSource)) {
    throw new Error(
      `[sdk bundle] cli.js not found in CLI package at: ${cliJsSource}`,
    );
  }
  cpSync(cliJsSource, join(sdkCliDistDir, 'cli.js'));
  console.log('[sdk bundle] ✓ cli.js copied');

  copyOptionalDir(
    join(cliDistDir, 'chunks'),
    join(sdkCliDistDir, 'chunks'),
    'chunks',
  );
  copyOptionalDir(
    join(cliDistDir, 'vendor'),
    join(sdkCliDistDir, 'vendor'),
    'vendor',
  );
  copyOptionalDir(
    join(cliDistDir, 'locales'),
    join(sdkCliDistDir, 'locales'),
    'locales',
  );

  bundleSplitNativePackages(cliDistDir, sdkCliDistDir);

  console.log('[sdk bundle] CLI bundled successfully from npm package');
}

function findNativePackageDir(cliDistDir, spec, expectedVersion) {
  const cliParent = dirname(cliDistDir);
  const candidates = [
    join(cliParent, 'native', spec.id, 'package'),
    join(cliParent, 'native', spec.id),
    join(cliParent, 'dist-native', spec.id),
    join(cliDistDir, 'node_modules', spec.packageName),
    join(cliParent, `native-${spec.id}`),
  ];

  for (const candidate of candidates) {
    const manifestPath = join(candidate, 'package.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (
        manifest.name === spec.packageName &&
        manifest.version === expectedVersion
      ) {
        return candidate;
      }
    } catch {
      // Ignore malformed candidate and keep searching.
    }
  }
  return null;
}

function bundleSplitNativePackages(cliDistDir, sdkCliDistDir) {
  const manifestPath = join(cliDistDir, 'package.json');
  if (!existsSync(manifestPath)) {
    throw new Error(
      `[sdk bundle] package.json not found in CLI package at: ${manifestPath}`,
    );
  }

  const cliManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const optionalDeps = cliManifest?.optionalDependencies ?? {};
  // release-sdk.yml's npm_latest mode can pair an older SDK commit with a newer
  // CLI that adds platform packages unknown to this commit; the workflow has
  // already pre-merged those packages into vendor/ and validates the final SDK
  // tarball against the workflow ref's manifest.
  const selectedSpecs = selectNativePlatformSpecsForManifest(cliManifest, {
    strict: false,
  });
  const sdkVendorDir = join(sdkCliDistDir, 'vendor');
  if (selectedSpecs.length === 0) {
    // Legacy pre-split CLI tarball: verify ripgrep binaries were actually
    // copied from vendor/ rather than silently shipping a stripped tree.
    for (const spec of CORE_NATIVE_PLATFORM_SPECS) {
      const rgLeaf = spec.os === 'win32' ? 'rg.exe' : 'rg';
      const rgPath = join(sdkVendorDir, 'ripgrep', spec.vendorDir, rgLeaf);
      if (!existsSync(rgPath)) {
        throw new Error(
          `[sdk bundle] Missing bundled ripgrep binary for ${spec.id}: vendor/ripgrep/${spec.vendorDir}/${rgLeaf}`,
        );
      }
    }
    return;
  }

  for (const spec of selectedSpecs) {
    const expectedVersion = optionalDeps[spec.packageName];
    if (typeof expectedVersion !== 'string' || !expectedVersion) {
      throw new Error(
        `[sdk bundle] CLI package.json omits optionalDependency ${spec.packageName}`,
      );
    }
    const nativePkgDir = findNativePackageDir(
      cliDistDir,
      spec,
      expectedVersion,
    );
    const alreadyMerged = spec.requiredTools
      .filter((tool) =>
        nativeToolShipsAtVersion(tool, spec.vendorDir, expectedVersion),
      )
      .every((tool) => {
        const toolSpec = NATIVE_VENDOR_TOOLS.find(
          (entry) => entry.tool === tool,
        );
        return (
          toolSpec &&
          existsSync(
            join(
              sdkVendorDir,
              tool,
              spec.vendorDir,
              toolSpec.binaryName(spec.os),
            ),
          )
        );
      });
    if (!nativePkgDir && !alreadyMerged) {
      throw new Error(
        `[sdk bundle] Missing extracted native platform package ${spec.packageName}@${expectedVersion} for ${cliDistDir}`,
      );
    }

    for (const { tool, binaryName, extraFiles } of NATIVE_VENDOR_TOOLS) {
      const leaf = binaryName(spec.os);
      const destBinary = join(sdkVendorDir, tool, spec.vendorDir, leaf);
      if (nativePkgDir) {
        const srcBinary = join(
          nativePkgDir,
          'vendor',
          tool,
          spec.vendorDir,
          leaf,
        );
        if (existsSync(srcBinary)) {
          mkdirSync(dirname(destBinary), { recursive: true });
          copyFileSync(srcBinary, destBinary);
          for (const extra of extraFiles) {
            const srcExtra = join(nativePkgDir, 'vendor', tool, extra);
            if (existsSync(srcExtra)) {
              copyFileSync(srcExtra, join(sdkVendorDir, tool, extra));
            }
          }
        }
      }
      if (!existsSync(destBinary)) {
        if (
          spec.requiredTools.includes(tool) &&
          nativeToolShipsAtVersion(tool, spec.vendorDir, expectedVersion)
        ) {
          throw new Error(
            `[sdk bundle] Missing required native binary in ${spec.packageName}@${expectedVersion}: vendor/${tool}/${spec.vendorDir}/${leaf}`,
          );
        }
        continue;
      }
      if (spec.os !== 'win32' && process.platform !== 'win32') {
        chmodSync(destBinary, 0o755);
      }
    }
    console.log(
      `[sdk bundle] ✓ merged ${spec.packageName}@${expectedVersion} native binaries`,
    );
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(__filename)
) {
  bundleCliFromNpm();
}
