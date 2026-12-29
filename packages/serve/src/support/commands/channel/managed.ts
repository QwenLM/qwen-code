/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedDwsAdapter,
  createManagedDwsDeps,
  dwsSettings,
} from '@qwen-code/channel-dws';
import {
  ManagedFeishuAdapter,
  createManagedFeishuDeps,
  feishuSettings,
} from '@qwen-code/channel-feishu';
import {
  ManagedGitlabAdapter,
  createManagedGitlabDeps,
} from '@qwen-code/channel-gitlab';
import {
  ManagedQqAdapter,
  createManagedQqDeps,
  qqSettings,
} from '@qwen-code/channel-qqbot';
import {
  ManagedTelegramAdapter,
  createManagedTelegramDeps,
  telegramSettings,
} from '@qwen-code/channel-telegram';
import {
  ManagedWeixinAdapter,
  createManagedWeixinDeps,
  weixinSettings,
} from '@qwen-code/channel-weixin';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { getPlugin } from './channel-registry.js';
import {
  createManagedChannelDispatcherCommand,
  type ManagedChannelCommandSpec,
  type ManagedChannelExtensionAdapterSpec,
} from './managed-channel-command.js';
import { managedDingtalkSpec } from './managed-dingtalk.js';
import { managedEmailSpec } from './managed-email.js';
import { managedGithubSpec } from './managed-github.js';
import { managedWecomSpec } from './managed-wecom.js';
import { createScopedProxyFetch, resolveProxyUrl } from './proxy.js';
import type { ParsedChannel } from './runtime.js';

const managedFeishuSpec: ManagedChannelCommandSpec = {
  command: 'managed-feishu <name>',
  adapterType: 'feishu',
  label: 'Feishu',
  nameDescribe: 'The configured Feishu channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution and managed state scoping',
  createAdapter: (channel, controlPlane, cwd) => {
    const settings = loadSettings(cwd);
    const proxy = resolveProxyUrl(
      undefined,
      settings.merged.proxy as string | undefined,
    );
    const credentials = feishuSettings(channel.config);
    return new ManagedFeishuAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      controlPlane,
      deps: createManagedFeishuDeps(proxy, {
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
      }),
    });
  },
};

const managedWeixinSpec: ManagedChannelCommandSpec = {
  command: 'managed-weixin <name>',
  adapterType: 'weixin',
  label: 'Weixin',
  nameDescribe: 'The configured Weixin channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution and managed state scoping',
  createAdapter: (channel, controlPlane, cwd) => {
    const settings = loadSettings(cwd);
    const proxy = resolveProxyUrl(
      undefined,
      settings.merged.proxy as string | undefined,
    );
    const resolved = weixinSettings(channel.config);
    return new ManagedWeixinAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      settings: resolved,
      controlPlane,
      deps: createManagedWeixinDeps({
        baseUrl: resolved.baseUrl,
        token: resolved.token,
        ...(proxy ? { fetchImpl: createScopedProxyFetch(proxy) } : {}),
      }),
    });
  },
};

const managedQqSpec: ManagedChannelCommandSpec = {
  command: 'managed-qq <name>',
  adapterType: 'qq',
  label: 'QQ',
  nameDescribe: 'The configured QQ channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution and managed state scoping',
  createAdapter: (channel, controlPlane) => {
    const resolved = qqSettings(channel.config, channel.name);
    return new ManagedQqAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      settings: resolved,
      controlPlane,
      deps: createManagedQqDeps({ settings: resolved }),
    });
  },
};

const managedGitlabSpec: ManagedChannelCommandSpec = {
  command: 'managed-gitlab <name>',
  adapterType: 'gitlab',
  label: 'GitLab',
  nameDescribe: 'The configured GitLab channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution and managed state scoping',
  createAdapter: (channel, controlPlane, cwd) => {
    const settings = loadSettings(cwd);
    const proxy = resolveProxyUrl(
      undefined,
      settings.merged.proxy as string | undefined,
    );
    return new ManagedGitlabAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      rawConfig: channel.rawConfig,
      controlPlane,
      deps: createManagedGitlabDeps(
        proxy
          ? {
              createFetch: async () => ({
                fetch: createScopedProxyFetch(proxy),
              }),
            }
          : undefined,
      ),
    });
  },
};

const managedDwsSpec: ManagedChannelCommandSpec = {
  command: 'managed-dws <name>',
  adapterType: 'dws',
  label: 'DWS',
  nameDescribe: 'The configured DWS channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution and managed state scoping',
  createAdapter: (channel, controlPlane) => {
    const settings = dwsSettings(channel.config);
    return new ManagedDwsAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      controlPlane,
      deps: createManagedDwsDeps({
        executable: settings.executable,
        profile: settings.profile,
      }),
    });
  },
};

const managedTelegramSpec: ManagedChannelCommandSpec = {
  command: 'managed-telegram <name>',
  adapterType: 'telegram',
  label: 'Telegram',
  nameDescribe: 'The configured Telegram channel to run on the managed path',
  cwdDescribe:
    'Local workspace for channel config resolution and managed state scoping',
  createAdapter: (channel, controlPlane, cwd) => {
    const settings = loadSettings(cwd);
    const proxy = resolveProxyUrl(
      undefined,
      settings.merged.proxy as string | undefined,
    );
    const credentials = telegramSettings(channel.config);
    return new ManagedTelegramAdapter({
      name: channel.name,
      cwd: channel.config.cwd,
      config: channel.config,
      controlPlane,
      deps: createManagedTelegramDeps({
        token: credentials.token,
        proxyUrl: proxy,
      }),
    });
  },
};

// Adding a platform to the managed path is one entry here: the dispatcher resolves
// the configured channel type against these specs, so no new per-platform command
// file is needed.
const specs: readonly ManagedChannelCommandSpec[] = [
  managedEmailSpec,
  managedDingtalkSpec,
  managedGithubSpec,
  managedWecomSpec,
  managedFeishuSpec,
  managedWeixinSpec,
  managedQqSpec,
  managedGitlabSpec,
  managedDwsSpec,
  managedTelegramSpec,
];

async function resolveExtensionAdapter(
  channel: ParsedChannel,
): Promise<ManagedChannelExtensionAdapterSpec | undefined> {
  const channelType = channel.config['type'];
  if (typeof channelType !== 'string') return undefined;
  const plugin = await getPlugin(channelType);
  if (typeof plugin?.createManagedAdapter !== 'function') return undefined;
  return {
    label: plugin.displayName,
    createAdapter: (parsed, controlPlane, cwd) => {
      const settings = loadSettings(cwd);
      const proxy = resolveProxyUrl(
        undefined,
        settings.merged.proxy as string | undefined,
      );
      return plugin.createManagedAdapter!({
        name: parsed.name,
        cwd: parsed.config.cwd,
        config: parsed.config,
        rawConfig: parsed.rawConfig,
        controlPlane,
        proxy,
      });
    },
  };
}

export const managedChannelCommand = createManagedChannelDispatcherCommand(
  specs,
  { resolveExtensionAdapter },
);
