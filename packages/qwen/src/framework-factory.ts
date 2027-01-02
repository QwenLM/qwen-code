/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AppPlugin, CliFrameworkFactory } from '@qwen-code/cli';
import type { PluginManager, PluginManagerHost } from '@qwen-code/core';
import { createQwenPluginManager } from './legacy-extensions-plugin-manager.js';
import { withHistoryOwners } from './legacy-transcript/history-owner.js';

function withQwenPluginManager<
  T extends { createPluginManager(host: PluginManagerHost): PluginManager },
>(framework: T): T {
  framework.createPluginManager = createQwenPluginManager;
  return framework;
}

export const createQwenFramework: CliFrameworkFactory = async (
  signal,
  settings,
  mode,
  input,
) => {
  const frameworkModule = await import('@qwen-code/cli/framework');
  if (mode !== 'command' && mode !== 'acp') {
    const startup =
      mode === 'headless' || mode === 'tui'
        ? (input.workspaceRoot ?? process.cwd())
        : undefined;
    input = withHistoryOwners(input, startup);
  }
  switch (mode) {
    case 'tui': {
      const { LegacyResumeAppPlugin } = await import(
        './legacy-transcript/legacy-resume-plugin.js'
      );
      class QwenTuiAppFramework extends frameworkModule.TuiAppFramework {
        protected override createAppPlugins(): readonly AppPlugin[] {
          return [...super.createAppPlugins(), new LegacyResumeAppPlugin()];
        }

        override createPluginManager(host: PluginManagerHost): PluginManager {
          return createQwenPluginManager(host);
        }
      }
      return new QwenTuiAppFramework(signal, settings, input);
    }
    case 'acp': {
      const { QwenAcpAppFramework } = await import(
        './acp/qwen-acp-app-framework.js'
      );
      return new QwenAcpAppFramework(signal, settings, input);
    }
    case 'sdk':
      return withQwenPluginManager(
        new frameworkModule.SdkAppFramework(signal, settings, input),
      );
    case 'headless':
      return withQwenPluginManager(
        new frameworkModule.HeadlessAppFramework(signal, settings, input),
      );
    case 'daemon':
      return withQwenPluginManager(
        new frameworkModule.DaemonAppFramework(signal, settings, input),
      );
    case 'remoteWorker':
      return withQwenPluginManager(
        new frameworkModule.RemoteWorkerAppFramework(signal, settings, input),
      );
    case 'command':
      return withQwenPluginManager(
        new frameworkModule.CommandAppFramework(signal, settings, input),
      );
    default:
      throw new Error(`Unsupported framework entry: ${String(mode)}`);
  }
};
