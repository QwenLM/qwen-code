#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Get the package root directory
const packageRoot = path.join(__dirname, '..');
const vendorDir = path.join(packageRoot, 'vendor', 'ripgrep');
const landlockVendorDir = path.join(packageRoot, 'vendor', 'landlock-run');
const sessionScanVendorDir = path.join(packageRoot, 'vendor', 'session-scan');

/**
 * Remove quarantine attribute and set executable permissions on macOS/Linux
 * This script never throws errors to avoid blocking npm workflows.
 */
export function setupRipgrepBinaries({
  platform = process.platform,
  arch = process.arch,
  vendorDir: targetVendorDir = vendorDir,
} = {}) {
  try {
    if (!fs.existsSync(targetVendorDir)) {
      console.log('ℹ Vendor directory not found, skipping ripgrep setup');
      return false;
    }

    // Determine the binary directory based on platform and architecture
    let binaryDir;
    if (platform === 'darwin' || platform === 'linux') {
      const archStr = arch === 'x64' || arch === 'arm64' ? arch : null;
      if (archStr) {
        binaryDir = path.join(targetVendorDir, `${archStr}-${platform}`);
      }
    } else if (platform === 'win32') {
      // Windows doesn't need these fixes
      console.log('ℹ Windows detected, skipping ripgrep setup');
      return false;
    }

    if (!binaryDir || !fs.existsSync(binaryDir)) {
      console.log(
        `ℹ Binary directory not found for ${platform}-${arch}, skipping ripgrep setup`,
      );
      return false;
    }

    const rgBinary = path.join(binaryDir, 'rg');

    if (!fs.existsSync(rgBinary)) {
      console.log(`ℹ Ripgrep binary not found at ${rgBinary}, skipping setup`);
      return false;
    }

    try {
      // Set executable permissions
      fs.chmodSync(rgBinary, 0o755);
      console.log(`✓ Set executable permissions on ${rgBinary}`);

      // On macOS, remove quarantine attribute
      if (platform === 'darwin') {
        try {
          execFileSync('xattr', ['-d', 'com.apple.quarantine', rgBinary], {
            stdio: 'pipe',
          });
          console.log(`✓ Removed quarantine attribute from ${rgBinary}`);
        } catch {
          // Quarantine attribute might not exist, which is fine
          console.log('ℹ Quarantine attribute not present or already removed');
        }
      }
      return true;
    } catch (error) {
      console.log(
        `⚠ Could not complete ripgrep setup: ${error.message || 'Unknown error'}`,
      );
      console.log('  This is not critical - ripgrep may still work correctly');
      return false;
    }
  } catch (error) {
    console.log(
      `⚠ Ripgrep setup encountered an issue: ${error.message || 'Unknown error'}`,
    );
    console.log('  Continuing anyway - this should not affect functionality');
    return false;
  }
}

function setupLandlockBinary() {
  if (process.platform !== 'linux') return;
  if (process.arch !== 'x64' && process.arch !== 'arm64') return;
  const binary = path.join(
    landlockVendorDir,
    `${process.arch}-linux`,
    'qwen-landlock-run',
  );
  if (!fs.existsSync(binary)) return;
  try {
    fs.chmodSync(binary, 0o755);
    console.log(`✓ Set executable permissions on ${binary}`);
  } catch (error) {
    console.log(
      `⚠ Could not set Landlock helper permissions: ${error.message || 'Unknown error'}`,
    );
  }
}

export function isSessionScanPlatformSupported(
  platform = process.platform,
  arch = process.arch,
) {
  if (platform !== 'linux' && platform !== 'darwin') return false;
  return (
    arch === 'x64' ||
    arch === 'arm64' ||
    (platform === 'linux' && arch === 'riscv64')
  );
}

export function setupSessionScanBinary({
  platform = process.platform,
  arch = process.arch,
  vendorDir: targetVendorDir = sessionScanVendorDir,
} = {}) {
  if (!isSessionScanPlatformSupported(platform, arch)) return false;
  const binary = path.join(
    targetVendorDir,
    `${arch}-${platform}`,
    'qwen-session-scan',
  );
  if (!fs.existsSync(binary)) return false;
  try {
    fs.chmodSync(binary, 0o755);
    console.log(`✓ Set executable permissions on ${binary}`);
    if (platform === 'darwin') {
      try {
        execFileSync('xattr', ['-d', 'com.apple.quarantine', binary], {
          stdio: 'pipe',
        });
      } catch {
        // Quarantine attribute may not exist.
      }
    }
    return true;
  } catch (error) {
    console.log(
      `⚠ Could not set session-scan helper permissions: ${error.message || 'Unknown error'}`,
    );
    return false;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

// Wrap the entire execution to ensure no errors escape to npm
if (isExecutedDirectly()) {
  try {
    setupRipgrepBinaries();
    setupLandlockBinary();
    setupSessionScanBinary();
  } catch {
    // Last resort catch - never let errors block npm
    console.log('⚠ Postinstall script encountered an unexpected error');
    console.log('  This will not affect the installation');
  }
}
