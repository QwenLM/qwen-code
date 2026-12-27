#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveWorkerRole } from '@qwen-code/serve/worker-roles.js';
import { translateLegacyArgv } from './legacy-argv.js';
import { prepareLegacyTranscripts } from './legacy-transcript/index.js';

const args = process.argv.slice(2);
const role = resolveWorkerRole(args);
if (role || args[0] === 'serve' || args[0] === 'daemon') {
  void import('./serve/index.js').then(({ runServeEntry }) =>
    runServeEntry(args, role),
  );
} else {
  void runKernelCli();
}

async function runKernelCli(): Promise<void> {
  // The kernel reads process.argv only when it needs it, so every later parse
  // sees the translated argv.
  const translated = translateLegacyArgv(args);
  if ('error' in translated) {
    process.stderr.write(`${translated.error}\n`);
    process.exitCode = 1;
  } else {
    process.argv.splice(2, Infinity, ...translated.argv);
    try {
      prepareLegacyTranscripts();
    } catch {
      // Legacy transcript compatibility must never block CLI startup.
    }
    const { runCli } = await import('@qwen-code/cli');
    await runCli({
      defaultAuthType: 'openai',
      defaultThemePair: { dark: 'Qwen Dark', light: 'Qwen Light' },
      createFramework: async (...args) => {
        const { createQwenFramework } = await import('./framework-factory.js');
        return createQwenFramework(...args);
      },
      prepareSettings: async () => {
        const { prepareQwenSettings } = await import(
          './settings-preparation.js'
        );
        return prepareQwenSettings({
          cliModel: translated.model,
          explicitHeadless: translated.headless,
        });
      },
      declarations: async () => {
        const { createCommandDeclarations } = await import(
          './command-declarations.js'
        );
        return createCommandDeclarations();
      },
    });
  }
}
