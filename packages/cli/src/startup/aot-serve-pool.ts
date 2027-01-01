/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { aotBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';

const poolSize = '16';
const owner = 'QWEN_CODE_PRIVATE_AOT_POOL_PID';

export function configureAotServePool(): void {
  const { argv, env, execPath } = process;
  if (
    argv[2] !== 'serve' ||
    process.platform !== 'linux' ||
    (process.arch !== 'x64' && process.arch !== 'arm64') ||
    !aotBundleDir()
  ) {
    return;
  }

  // Consume only our own default before workers and tools inherit the environment.
  if (env[owner] === String(process.pid)) {
    delete env[owner];
    if (env['UV_THREADPOOL_SIZE'] === poolSize)
      delete env['UV_THREADPOOL_SIZE'];
    return;
  }
  if (env['UV_THREADPOOL_SIZE'] !== undefined || !process.execve) return;

  // Bun reads the pool size before JS runs. daemon start bypasses the shell
  // launcher, so replace the process once, preserving its PID and CLI arguments.
  try {
    process.execve(execPath, [execPath, ...argv.slice(2)], {
      ...env,
      UV_THREADPOOL_SIZE: poolSize,
      [owner]: String(process.pid),
    });
  } catch {
    // A host that disallows exec can still serve with Bun's original pool.
  }
}
