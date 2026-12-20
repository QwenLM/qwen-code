/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cliServeHost } from './serve-host.js';

describe('cliServeHost', () => {
  it('takes the default sandbox image from the CLI package manifest', async () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { config: { sandboxImageUri: string } };

    await expect(cliServeHost.getDefaultSandboxImage?.()).resolves.toBe(
      manifest.config.sandboxImageUri,
    );
  });
});
