/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Entry of the single-file executable; scripts/build-qwen-aot.ts compiles it.
// The import order matters: zod settings first, then the native modules are
// unpacked, and only then does anything that may use either load.
import './zod-jitless.js';
// eslint-disable-next-line import/no-internal-modules -- the package root loads all of Core
import '@qwen-code/core/dist/src/bootstrap/bunNativesBootstrap.js';
import { createRequire } from 'node:module';

if (process.argv[2] === '--internal-stdio-guard') {
  // The kernel starts this guard, which stops MCP servers left behind by a
  // killed CLI, with `node --eval <source>`. The executable has no --eval, so
  // the build renames the flag.
  new Function('require', process.argv[3]!)(createRequire(import.meta.url));
} else {
  void import('../main.js');
}
