#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runCli } from '@qwen-code/cli';
import { translateLegacyArgv } from './legacy-argv.js';
import { prepareLegacyTranscripts } from './legacy-transcript/index.js';

// The kernel reads process.argv only when it needs it, so every later parse
// sees the translated argv.
const translated = translateLegacyArgv(process.argv.slice(2));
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
  void runCli({
    defaultAuthType: 'openai',
    defaultThemePair: { dark: 'Qwen Dark', light: 'Qwen Light' },
    createFramework: async (...args) => {
      const { createQwenFramework } = await import('./framework-factory.js');
      return createQwenFramework(...args);
    },
    prepareSettings: async () => {
      const { prepareQwenSettings } = await import('./settings-preparation.js');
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
