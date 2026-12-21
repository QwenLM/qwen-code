/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Argv, CommandModule } from 'yargs';
import type { ManagedChannelRuntime } from '@qwen-code/channel-base';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { HttpManagedChannelControlPlane } from './managed-channel-client.js';
import {
  loadChannelsConfig,
  loadChannelsFromExtensions,
  parseConfiguredChannels,
  type ParsedChannel,
} from './runtime.js';

export type { ManagedChannelRuntime } from '@qwen-code/channel-base';

export interface ManagedChannelArgs {
  name: string;
  'control-plane': string;
  tenant: string;
  actor: string;
  workspace: string;
  'channel-id'?: string;
  'cwd-relative': string;
  cwd: string;
}

export interface ManagedChannelExtensionAdapterSpec {
  /** Display label used in the running message. */
  readonly label: string;
  /** Builds the extension-provided managed adapter. */
  readonly createAdapter: (
    channel: ParsedChannel,
    controlPlane: HttpManagedChannelControlPlane,
    cwd: string,
  ) => ManagedChannelRuntime | Promise<ManagedChannelRuntime>;
}

export interface ManagedChannelDispatcherOptions {
  /**
   * Resolves a managed adapter for a channel type not served by a built-in
   * spec, such as an extension plugin implementing `createManagedAdapter`.
   */
  readonly resolveExtensionAdapter?: (
    channel: ParsedChannel,
  ) =>
    | ManagedChannelExtensionAdapterSpec
    | undefined
    | Promise<ManagedChannelExtensionAdapterSpec | undefined>;
}

export interface ManagedChannelCommandSpec {
  /** The yargs command string, e.g. 'managed-dingtalk <name>'. */
  command: string;
  /** The configured channel type this command serves. */
  adapterType: string;
  /** Display label used in the type-refusal and running messages. */
  label: string;
  nameDescribe: string;
  cwdDescribe: string;
  /**
   * Builds the provider adapter. `cwd` is the raw `--cwd` argument (the proxy
   * resolution reads it), distinct from the resolved `channel.config.cwd`.
   */
  createAdapter: (
    channel: ParsedChannel,
    controlPlane: HttpManagedChannelControlPlane,
    cwd: string,
  ) => ManagedChannelRuntime | Promise<ManagedChannelRuntime>;
}

function buildManagedChannelArgs(
  yargs: Argv<unknown>,
  nameDescribe: string,
  cwdDescribe: string,
): Argv<ManagedChannelArgs> {
  return yargs
    .positional('name', {
      type: 'string',
      demandOption: true,
      describe: nameDescribe,
    })
    .option('control-plane', {
      type: 'string',
      demandOption: true,
      description: 'Internal listener base URL of the managed control plane',
    })
    .option('tenant', {
      type: 'string',
      demandOption: true,
      description: 'Tenant the channel belongs to',
    })
    .option('actor', {
      type: 'string',
      demandOption: true,
      description: 'Actor that owns the Sessions the channel creates',
    })
    .option('workspace', {
      type: 'string',
      demandOption: true,
      description: 'Registered Workspace the channel Sessions bind to',
    })
    .option('channel-id', {
      type: 'string',
      description: 'Channel instance id (defaults to the channel name)',
    })
    .option('cwd-relative', {
      type: 'string',
      default: '.',
      description: 'Relative directory inside the Workspace',
    })
    .option('cwd', {
      type: 'string',
      default: process.cwd(),
      description: cwdDescribe,
    }) as Argv<ManagedChannelArgs>;
}

async function runManagedChannelLifecycle(
  spec: Pick<ManagedChannelCommandSpec, 'label' | 'createAdapter'>,
  channel: ParsedChannel,
  argv: ManagedChannelArgs,
): Promise<void> {
  const controlPlane = new HttpManagedChannelControlPlane({
    baseUrl: argv['control-plane'],
    tenantId: argv.tenant,
    channelId: argv['channel-id'] ?? argv.name,
    actorId: argv.actor,
    workspaceId: argv.workspace,
    cwdRelative: argv['cwd-relative'],
  });
  const adapter = await spec.createAdapter(channel, controlPlane, argv.cwd);
  await adapter.connect();
  // Format matched by `hasChannelReadyLine` in
  // `packages/cli/src/serve/managed-local-channels.ts`.
  writeStderrLine(
    `Managed ${spec.label} channel "${channel.name}" is running (generation ${adapter.generation}).`,
  );
  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  await adapter.disconnect();
}

export function createManagedChannelCommand(
  spec: ManagedChannelCommandSpec,
): CommandModule<unknown, ManagedChannelArgs> {
  return {
    command: spec.command,
    describe: false,
    builder: (yargs) =>
      buildManagedChannelArgs(yargs, spec.nameDescribe, spec.cwdDescribe),
    handler: async (argv) => {
      const [channel] = await parseConfiguredChannels(
        loadChannelsConfig(argv.cwd),
        [argv.name],
        { defaultCwd: argv.cwd },
      );
      if (channel?.config['type'] !== spec.adapterType) {
        const article = /^[aeiou]/i.test(spec.label) ? 'an' : 'a';
        throw new Error(
          `Channel "${argv.name}" is not ${article} ${spec.label} channel; the managed path serves ${spec.label} only.`,
        );
      }
      await runManagedChannelLifecycle(spec, channel, argv);
    },
  };
}

/**
 * Unified `qwen channel managed <name>` dispatcher that resolves the adapter
 * factory from the configured channel's `type`, avoiding per-platform CLI
 * boilerplate as additional channels adopt the managed path.
 */
export function createManagedChannelDispatcherCommand(
  specs: readonly ManagedChannelCommandSpec[],
  options: ManagedChannelDispatcherOptions = {},
): CommandModule<unknown, ManagedChannelArgs> {
  const byType = new Map<string, ManagedChannelCommandSpec>(
    specs.map((spec) => [spec.adapterType, spec]),
  );
  const supportedTypes = specs.map((spec) => spec.adapterType).join(', ');
  return {
    command: 'managed <name>',
    describe: false,
    builder: (yargs) =>
      buildManagedChannelArgs(
        yargs,
        'The configured channel to run on the managed path',
        'Local workspace for channel config resolution and managed state scoping',
      ),
    handler: async (argv) => {
      await loadChannelsFromExtensions(argv.cwd);
      const [channel] = await parseConfiguredChannels(
        loadChannelsConfig(argv.cwd),
        [argv.name],
        { defaultCwd: argv.cwd },
      );
      const channelType = channel?.config['type'];
      const builtIn =
        typeof channelType === 'string' ? byType.get(channelType) : undefined;
      const spec =
        builtIn ??
        (channel
          ? await options.resolveExtensionAdapter?.(channel)
          : undefined);
      if (!channel || !spec) {
        throw new Error(
          `Channel "${argv.name}" has type "${String(channelType ?? 'unknown')}", which is not enabled on the managed path (supported: ${supportedTypes}).`,
        );
      }
      await runManagedChannelLifecycle(spec, channel, argv);
    },
  };
}
