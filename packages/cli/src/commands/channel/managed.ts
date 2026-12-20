/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ManagedFeishuAdapter,
  createManagedFeishuDeps,
  feishuSettings,
} from '@qwen-code/channel-feishu';
import {
  ManagedWeixinAdapter,
  createManagedWeixinDeps,
  weixinSettings,
} from '@qwen-code/channel-weixin';
import { loadSettings } from '../../config/settings.js';
import { loadUndici } from '../../utils/load-undici.js';
import {
  createManagedChannelDispatcherCommand,
  type ManagedChannelCommandSpec,
} from './managed-channel-command.js';
import { managedDingtalkSpec } from './managed-dingtalk.js';
import { managedEmailSpec } from './managed-email.js';
import { managedGithubSpec } from './managed-github.js';
import { managedWecomSpec } from './managed-wecom.js';
import { resolveProxyUrl } from './proxy.js';

function createScopedProxyFetch(proxyUrl: string): typeof fetch {
  return async (input, init) => {
    const { EnvHttpProxyAgent } = await loadUndici();
    const dispatcher = new EnvHttpProxyAgent({
      httpProxy: proxyUrl,
      httpsProxy: proxyUrl,
    });
    try {
      const requestInit: RequestInit & { dispatcher?: unknown } = {
        ...init,
        dispatcher,
      };
      const resp = await fetch(input, requestInit);
      const body =
        resp.status === 204 || resp.status === 205 || resp.status === 304
          ? null
          : await resp.arrayBuffer();
      return new Response(body, {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      });
    } finally {
      await dispatcher.destroy().catch(() => undefined);
    }
  };
}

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
];

export const managedChannelCommand =
  createManagedChannelDispatcherCommand(specs);
