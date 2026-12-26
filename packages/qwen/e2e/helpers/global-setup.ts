/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// A missing build makes every run throw, which would satisfy every pending
// case; stop the whole run instead. Kept free of vitest imports, which
// globalSetup cannot load.
export default function setup(): void {
  const executable = process.env['QWEN_E2E_EXECUTABLE'];
  if (executable) {
    if (existsSync(executable)) return;
    throw new Error(`QWEN_E2E_EXECUTABLE is missing: ${executable}`);
  }
  const cli = fileURLToPath(new URL('../../dist/main.js', import.meta.url));
  if (!existsSync(cli)) {
    throw new Error(`${cli} is missing; run \`npm run build\` first.`);
  }
}
