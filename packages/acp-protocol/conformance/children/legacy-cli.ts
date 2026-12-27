/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildUnderTest } from '../child-under-test.js';

const CLI = fileURLToPath(new URL('../../../../dist/cli.js', import.meta.url));

/** `qwen --acp`, from the bundle. */
const legacyCli: ChildUnderTest = {
  name: 'legacy-cli',
  async launch({ home, modelBaseUrl, env }) {
    const qwenHome = path.join(home, '.qwen');
    await mkdir(qwenHome, { recursive: true });
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        telemetry: { enabled: false },
        privacy: { usageStatisticsEnabled: false },
      }),
    );
    return {
      command: process.execPath,
      args: [CLI, '--acp'],
      env: {
        ...env,
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: modelBaseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
      },
    };
  },
  toolCalls: {
    readFile: (input) => ({
      name: 'read_file',
      input: { file_path: input.path },
    }),
  },
  unsupported: {},
};

export default legacyCli;
