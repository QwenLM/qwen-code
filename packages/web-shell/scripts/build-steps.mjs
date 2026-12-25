/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(pkgRoot, 'dist');
const libTmpDir = join(pkgRoot, '.tmp-build-lib');
const transcriptTmpDir = join(pkgRoot, '.tmp-build-transcript');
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

function cleanupTmp() {
  rmSync(libTmpDir, { recursive: true, force: true });
  rmSync(transcriptTmpDir, { recursive: true, force: true });
}

// Run the four independent build targets concurrently, each writing to its own
// directory so `staticCompression` inside the app build cannot race with the
// library or transcript bundles. Merge library outputs into `dist/` afterwards
// so the final directory layout matches the serial build byte-for-byte.
async function main() {
  cleanupTmp();
  rmSync(distDir, { recursive: true, force: true });

  try {
    await Promise.all([
      runProcess('npx', ['vite', 'build'], {
        ...process.env,
        WEB_SHELL_EMPTY_OUT_DIR: '0',
      }),
      runProcess('npx', ['vite', 'build', '--config', 'vite.lib.config.ts'], {
        ...process.env,
        WEB_SHELL_LIB_OUT_DIR: '.tmp-build-lib',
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
          WEB_SHELL_LIB_OUT_DIR: '.tmp-build-transcript',
        },
      ),
      runProcess('npx', ['tsc', '-p', 'tsconfig.lib.json']),
    ]);

    for (const dir of [libTmpDir, transcriptTmpDir]) {
      if (existsSync(dir)) {
        cpSync(dir, distDir, { recursive: true, force: true });
      }
    }
  } finally {
    cleanupTmp();
  }

  // Lint & Static already regenerates and verifies NOTICES.txt on every PR;
  // skip the duplicate notice scan during the ephemeral CI test-tree build.
  if (!isTestTree) {
    await runProcess('npm', ['run', 'generate:notices']);
  }
}

await main();
