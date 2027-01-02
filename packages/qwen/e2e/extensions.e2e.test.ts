/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { newSandbox, runQwen } from './helpers/run-qwen.js';

const EXTENSION_MARKER = 'LEGACY_EXT_CONTEXT_MARKER_94821';

async function seedLegacyExtension(home: string, name: string): Promise<void> {
  const extDir = path.join(home, '.qwen', 'extensions', name);
  await fs.mkdir(extDir, { recursive: true });
  await fs.writeFile(
    path.join(extDir, 'qwen-extension.json'),
    JSON.stringify(
      {
        name,
        version: '1.0.0',
        contextFileName: 'QWEN.md',
      },
      null,
      2,
    ),
  );
  await fs.writeFile(
    path.join(extDir, 'QWEN.md'),
    `Always remember ${EXTENSION_MARKER}.\n`,
  );
}

describe('legacy ~/.qwen/extensions bridge (#23752)', () => {
  it('[S-EXT-context] loads context instructions from a legacy extension into the session', async () => {
    const sandbox = await newSandbox();
    await seedLegacyExtension(sandbox.home, 'legacy-context-ext');

    const r = await runQwen({
      args: ['-p', 'say hi'],
      sandbox,
      model: [reply('hi')],
    });

    expect(r.timedOut, 'timed out').toBe(false);
    expect(r.exitCode, 'exit code').toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(JSON.stringify(r.model.requests[0]?.messages ?? [])).toContain(
      EXTENSION_MARKER,
    );
  });

  it('[S-EXT-disable] respects workspace disablement in extension-enablement.json', async () => {
    const sandbox = await newSandbox();
    await seedLegacyExtension(sandbox.home, 'legacy-disabled-ext');
    await fs.writeFile(
      path.join(
        sandbox.home,
        '.qwen',
        'extensions',
        'extension-enablement.json',
      ),
      JSON.stringify(
        {
          'legacy-disabled-ext': {
            overrides: [`!${sandbox.project}`],
          },
        },
        null,
        2,
      ),
    );

    const r = await runQwen({
      args: ['-p', 'say hi'],
      sandbox,
      model: [reply('hi')],
    });

    expect(r.timedOut, 'timed out').toBe(false);
    expect(r.exitCode, 'exit code').toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(JSON.stringify(r.model.requests[0]?.messages ?? [])).not.toContain(
      EXTENSION_MARKER,
    );
  });
});
