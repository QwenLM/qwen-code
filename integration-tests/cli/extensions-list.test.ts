/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, vi } from 'vitest';
import { TestRig } from '../test-helper.js';
import { join } from 'node:path';

test('lists each command name when extensions share a display name', async () => {
  const rig = new TestRig();
  await rig.setup('extensions with a shared display name');
  try {
    vi.stubEnv('QWEN_CODE_LANG', 'en');
    const extensions = [
      { name: 'translator-a', version: '1.0.0' },
      { name: 'translator-b', version: '2.0.0' },
    ];
    for (const extension of extensions) {
      const dir = join('.qwen-home', 'extensions', extension.name);
      rig.mkdir(dir);
      rig.createFile(
        join(dir, 'qwen-extension.json'),
        JSON.stringify({ ...extension, displayName: 'Translator' }),
      );
    }

    await rig.runCommand(['extensions', 'list']);
    // runCommand also appends stderr, but the list belongs on stdout.
    const stdout = rig._lastRunStdout;
    for (const { name, version } of extensions) {
      expect(stdout).toContain(`Translator (${version})\n Name: ${name}\n`);
    }
  } finally {
    vi.unstubAllEnvs();
    await rig.cleanup();
  }
});
