/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Copy the already-built root dist/ folder into the extension dist/qwen-cli/.
 *
 * Assumes repoRoot/dist already exists (e.g. produced by `npm run bundle` and
 * optionally `npm run prepare:package`).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const extensionRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(extensionRoot, '..', '..');
const rootDistDir = path.join(repoRoot, 'dist');
const extensionDistDir = path.join(extensionRoot, 'dist');
const bundledCliDir = path.join(extensionDistDir, 'qwen-cli');

async function main() {
  const cliJs = path.join(rootDistDir, 'cli.js');
  const vendorDir = path.join(rootDistDir, 'vendor');

  if (!existsSync(cliJs) || !existsSync(vendorDir)) {
    throw new Error(
      `[copy-bundled-cli] Missing root dist artifacts. Expected:\n- ${cliJs}\n- ${vendorDir}\n\nRun root "npm run bundle" first.`,
    );
  }

  await fs.mkdir(extensionDistDir, { recursive: true });
  const existingNodeModules = path.join(bundledCliDir, 'node_modules');
  const tmpNodeModules = path.join(
    extensionDistDir,
    'qwen-cli.node_modules.tmp',
  );
  const keepNodeModules = existsSync(existingNodeModules);

  // Preserve destination node_modules if it exists (e.g. after packaging install).
  if (keepNodeModules) {
    await fs.rm(tmpNodeModules, { recursive: true, force: true });
    await fs.rename(existingNodeModules, tmpNodeModules);
  }

  await fs.rm(bundledCliDir, { recursive: true, force: true });
  await fs.mkdir(bundledCliDir, { recursive: true });

  await fs.cp(rootDistDir, bundledCliDir, { recursive: true });

  // If rootDistDir came from an npm-mode `prepare:package`, split native tools
  // (ripgrep, session-scan, landlock-run) were moved out of dist/vendor/ into
  // dist-native/<id>/vendor/. Restore them so the extension stays self-contained.
  const coreVendorDir = path.join(repoRoot, 'packages', 'core', 'vendor');
  for (const { tool, binary } of [
    { tool: 'ripgrep', binary: 'rg' },
    { tool: 'session-scan', binary: 'qwen-session-scan' },
    { tool: 'landlock-run', binary: 'qwen-landlock-run' },
  ]) {
    const destToolDir = path.join(bundledCliDir, 'vendor', tool);
    if (existsSync(destToolDir)) continue;
    const srcToolDir = path.join(coreVendorDir, tool);
    if (!existsSync(srcToolDir)) continue;
    await fs.cp(srcToolDir, destToolDir, {
      recursive: true,
      filter: (src) => path.relative(srcToolDir, src) !== 'src',
    });
    if (process.platform !== 'win32') {
      for (const entry of await fs.readdir(destToolDir, {
        withFileTypes: true,
      })) {
        if (!entry.isDirectory() || entry.name.endsWith('-win32')) continue;
        const binPath = path.join(destToolDir, entry.name, binary);
        if (existsSync(binPath)) {
          await fs.chmod(binPath, 0o755);
        }
      }
    }
  }

  if (keepNodeModules) {
    await fs.rename(tmpNodeModules, existingNodeModules);
  }

  console.log(`[copy-bundled-cli] Copied ${rootDistDir} -> ${bundledCliDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
