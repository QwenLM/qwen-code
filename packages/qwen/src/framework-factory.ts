/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AppPlugin, CliFrameworkFactory } from '@qwen-code/cli';
import type {
  ModelTransport,
  PluginManager,
  PluginManagerHost,
} from '@qwen-code/core';
import { createQwenPluginManager } from './legacy-extensions-plugin-manager.js';
import { withHistoryOwners } from './legacy-transcript/history-owner.js';
import { withQwenModelTransports } from './transport/qwen-chat-completions-transport.js';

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
        protected override createModelTransports(): readonly ModelTransport[] {
          return withQwenModelTransports(super.createModelTransports());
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
    case 'sdk': {
      class QwenSdkAppFramework extends frameworkModule.SdkAppFramework {
        protected override createModelTransports(): readonly ModelTransport[] {
          return withQwenModelTransports(super.createModelTransports());
        }

        override createPluginManager(host: PluginManagerHost): PluginManager {
          return createQwenPluginManager(host);
        }
      }
      return new QwenSdkAppFramework(signal, settings, input);
    }
    case 'headless': {
      class QwenHeadlessAppFramework extends frameworkModule.HeadlessAppFramework {
        protected override createModelTransports(): readonly ModelTransport[] {
          return withQwenModelTransports(super.createModelTransports());
        }

        override createPluginManager(host: PluginManagerHost): PluginManager {
          return createQwenPluginManager(host);
        }
      }
      return new QwenHeadlessAppFramework(signal, settings, input);
    }
    case 'daemon': {
      class QwenDaemonAppFramework extends frameworkModule.DaemonAppFramework {
        protected override createModelTransports(): readonly ModelTransport[] {
          return withQwenModelTransports(super.createModelTransports());
        }

        override createPluginManager(host: PluginManagerHost): PluginManager {
          return createQwenPluginManager(host);
        }
      }
      return new QwenDaemonAppFramework(signal, settings, input);
    }
    case 'remoteWorker': {
      class QwenRemoteWorkerAppFramework extends frameworkModule.RemoteWorkerAppFramework {
        protected override createModelTransports(): readonly ModelTransport[] {
          return withQwenModelTransports(super.createModelTransports());
        }

        override createPluginManager(host: PluginManagerHost): PluginManager {
          return createQwenPluginManager(host);
        }
      }
      return new QwenRemoteWorkerAppFramework(signal, settings, input);
    }
    case 'command': {
      class QwenCommandAppFramework extends frameworkModule.CommandAppFramework {
        protected override createModelTransports(): readonly ModelTransport[] {
          return withQwenModelTransports(super.createModelTransports());
        }

        override createPluginManager(host: PluginManagerHost): PluginManager {
          return createQwenPluginManager(host);
        }
      }
      return new QwenCommandAppFramework(signal, settings, input);
    }
    default:
      throw new Error(`Unsupported framework entry: ${String(mode)}`);
  }
};
