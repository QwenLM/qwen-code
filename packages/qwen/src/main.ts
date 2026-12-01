#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  runCli,
  type AppPlugin,
  type CliFrameworkFactory,
} from '@qwen-code/cli';
import { translateLegacyArgv } from './legacy-argv.js';
import { prepareLegacyTranscripts } from './legacy-transcript/index.js';

const createQwenFramework: CliFrameworkFactory = async (
  signal,
  settings,
  mode,
  input,
) => {
  const frameworkModule = await import('@qwen-code/cli/framework');
  switch (mode) {
    case 'tui': {
      const { LegacyResumeAppPlugin } = await import(
        './legacy-transcript/legacy-resume-plugin.js'
      );
      class QwenTuiAppFramework extends frameworkModule.TuiAppFramework {
        protected override createAppPlugins(): readonly AppPlugin[] {
          return [...super.createAppPlugins(), new LegacyResumeAppPlugin()];
        }
      }
      return new QwenTuiAppFramework(signal, settings, input);
    }
    case 'acp':
      return new frameworkModule.AcpAppFramework(signal, settings, input);
    case 'sdk':
      return new frameworkModule.SdkAppFramework(signal, settings, input);
    case 'headless':
      return new frameworkModule.HeadlessAppFramework(signal, settings, input);
    case 'daemon':
      return new frameworkModule.DaemonAppFramework(signal, settings, input);
    case 'remoteWorker':
      return new frameworkModule.RemoteWorkerAppFramework(
        signal,
        settings,
        input,
      );
    case 'command':
      return new frameworkModule.CommandAppFramework(signal, settings, input);
    default:
      throw new Error(`Unsupported framework entry: ${String(mode)}`);
  }
};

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
    createFramework: createQwenFramework,
    prepareSettings: async () => {
      const { prepareQwenSettings } = await import('./settings-preparation.js');
      return prepareQwenSettings();
    },
    declarations: async () => {
      const { createCommandDeclarations } = await import(
        './command-declarations.js'
      );
      return createCommandDeclarations();
    },
  });
}
