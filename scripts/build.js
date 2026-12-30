/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

const MANAGED_TRIGGER_FLAGS = new Set([
  '--managed',
  '--managed-host',
  '--no-java',
  '--no-web',
  '--no-bundle',
  '--verify-java',
  '--force',
]);

const cliArgs = process.argv.slice(2);
const usesManagedBuild = cliArgs.some((arg) => MANAGED_TRIGGER_FLAGS.has(arg));
let managedBuildModule = null;
if (usesManagedBuild) {
  managedBuildModule = await import('./managed-build.js');
  try {
    managedBuildModule.parseManagedBuildArgs(cliArgs);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

// Shared with the incremental CI build (scripts/ci-build-cache.mjs), which
// rebuilds only changed workspaces and so never reaches the rest of this file.
const preflight = () => {
  // Install if node_modules was removed (e.g. via npm run clean or scripts/clean.js)
  if (!existsSync(join(root, 'node_modules'))) {
    execSync('corepack pnpm install --frozen-lockfile', {
      stdio: 'inherit',
      cwd: root,
    });
  }

  // The root postinstall applies patches/ink+7.0.3.patch, and packages/cli
  // compiles against ink types only that patch adds: an install that skipped
  // lifecycle scripts fails the build with ~50 errors that all blame ink. The
  // patch creates frame-controller.d.ts, which pristine ink@7.0.3 lacks.
  const inkFrameController = join(
    root,
    'node_modules/ink/build/frame-controller.d.ts',
  );
  // patches/chokidar+4.0.3.patch adds this call to `_handleDir`, after its
  // watch attaches. A skipped postinstall leaves 4.0.3 installed without it,
  // and the lost-add race returns. A regenerated patch that edits this line
  // fails scripts/tests/package-scripts.test.js until the needle follows.
  const chokidarPatchNeedle =
    'if (closer && !initialAdd && !target && !tracked)';
  const hasChokidarPatch = () =>
    ['handler.js', 'esm/handler.js'].every((file) => {
      const handler = join(root, 'node_modules/chokidar', file);
      return (
        existsSync(handler) &&
        readFileSync(handler, 'utf8').includes(chokidarPatchNeedle)
      );
    });
  if (!existsSync(inkFrameController) || !hasChokidarPatch()) {
    execSync('npm run postinstall', { stdio: 'inherit', cwd: root });
    if (!existsSync(inkFrameController)) {
      console.error(
        'build: patches/ink+7.0.3.patch is not applied to node_modules/ink, so\n' +
          'packages/cli cannot typecheck against it. Run "npm run postinstall"\n' +
          'and resolve what patch-package reports.',
      );
      process.exit(1);
    }
    if (!hasChokidarPatch()) {
      console.error(
        'build: patches/chokidar+4.0.3.patch is not applied to both module formats.\n' +
          'Run "npm run postinstall" and resolve what patch-package reports.',
      );
      process.exit(1);
    }
  }
};

const generateSettingsSchema = () => {
  // The test-tree workflow generates and checks the schema after bundling.
  if (process.env.QWEN_CI_TEST_TREE === '1') return;
  execSync('node --import tsx/esm scripts/generate-settings-schema.ts', {
    stdio: 'inherit',
    cwd: root,
  });
};

preflight();
if (process.argv.includes('--preflight')) {
  process.exit(0);
}

if (managedBuildModule) {
  try {
    managedBuildModule.runManagedBuild(cliArgs, { root });
    generateSettingsSchema();
  } catch (error) {
    console.error(
      `[managed-build] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  process.exit(0);
}

// build all workspaces/packages in dependency order
execSync('npm run generate', { stdio: 'inherit', cwd: root });

// Select the CLI by path: the repository root has the same package name.
const cliOnly = process.argv.includes('--cli-only');
// Mobile MCP has an independent build and was never part of the root build.
const filter = cliOnly
  ? '--filter "{./packages/cli}..." --filter @qwen-code/node-repl-mcp --filter @qwen-code/channel-plugin-example --filter @qwen-code/generated-ui'
  : '--filter "!@qwen-code/mobile-mcp"';
execSync(`corepack pnpm -r ${filter} run build`, {
  stdio: 'inherit',
  cwd: root,
});

generateSettingsSchema();

// also build container image if sandboxing is enabled
// skip (-s) npm install + build since we did that above
try {
  execSync('node scripts/sandbox_command.js -q', {
    stdio: 'inherit',
    cwd: root,
  });
  if (
    process.env.BUILD_SANDBOX === '1' ||
    process.env.BUILD_SANDBOX === 'true'
  ) {
    execSync('node scripts/build_sandbox.js -s', {
      stdio: 'inherit',
      cwd: root,
    });
  }
} catch {
  // ignore
}
