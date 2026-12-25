/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(pkgRoot, 'dist');
const isTestTree = process.env['QWEN_CI_TEST_TREE'] === '1';

function runProcess(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: pkgRoot,
      env,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${command} ${args.join(' ')} exited with ${
              signal ? `signal ${signal}` : `code ${code}`
            }`,
          ),
        );
      }
    });
  });
}

// Run the four independent build targets concurrently, staging library and
// transcript outputs under `os.tmpdir()` (outside `packages/web-shell/`):
// 1. `staticCompression` inside the app build cannot race with library chunks.
// 2. `@tailwindcss/vite` (Oxide) scans non-gitignored files under Vite's root;
//    staging outside the repo guarantees no build pass can ever scan another
//    pass's emitted JS, keeping `transcript.js` hermetic and byte-identical
//    regardless of parallel vs serial execution order.
// Merge staged outputs into `dist/` afterwards so the final directory layout
// matches the serial build byte-for-byte.
async function main() {
  const stagingRoot = mkdtempSync(join(tmpdir(), 'qwen-web-shell-build-'));
  const libTmpDir = join(stagingRoot, 'lib');
  const transcriptTmpDir = join(stagingRoot, 'transcript');

  rmSync(distDir, { recursive: true, force: true });

  try {
    // `allSettled`, not `all`: every child must exit before the `finally`
    // removes the staging dirs the survivors are still writing into.
    const results = await Promise.allSettled([
      runProcess('npx', ['vite', 'build'], {
        ...process.env,
        WEB_SHELL_EMPTY_OUT_DIR: '0',
      }),
      runProcess('npx', ['vite', 'build', '--config', 'vite.lib.config.ts'], {
        ...process.env,
        WEB_SHELL_LIB_OUT_DIR: libTmpDir,
      }),
      runProcess(
        'npx',
        [
          'vite',
          'build',
          '--config',
          'vite.lib.config.ts',
          '--mode',
          'transcript',
        ],
        {
          ...process.env,
          WEB_SHELL_LIB_OUT_DIR: transcriptTmpDir,
        },
      ),
      runProcess('npx', ['tsc', '-p', 'tsconfig.lib.json']),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;

    for (const dir of [libTmpDir, transcriptTmpDir]) {
      if (existsSync(dir)) {
        cpSync(dir, distDir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }

  // Lint & Static already regenerates and verifies NOTICES.txt on every PR;
  // skip the duplicate notice scan during the ephemeral CI test-tree build.
  if (!isTestTree) {
    await runProcess('npm', ['run', 'generate:notices']);
  }
}

await main();
