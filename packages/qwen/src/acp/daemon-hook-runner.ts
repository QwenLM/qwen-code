/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigSource, HookRunner, type Config } from '@qwen-code/core';

type HookConfig = Parameters<HookRunner['executeHook']>[0];

/**
 * In an untrusted folder the kernel refuses to run any hook of an interactive
 * session. That would drop the daemon's tool guard, which is a hook, and the
 * user's own hooks, which 0.x runs. Project hooks stay off: the registry never
 * loads them there.
 */
export class DaemonHookRunner extends HookRunner {
  private readonly exempt: HookRunner;

  constructor(config: Config) {
    super(config);
    this.exempt = new HookRunner(
      Object.create(config, { isTrustedFolder: { value: () => true } }),
    );
  }

  override executeHook(
    ...args: Parameters<HookRunner['executeHook']>
  ): ReturnType<HookRunner['executeHook']> {
    return isExempt(args[0])
      ? this.exempt.executeHook(...args)
      : super.executeHook(...args);
  }
}

function isExempt(hook: HookConfig): boolean {
  if (hook.type === 'runtime') return hook.internal === true;
  // An agent hook would hand the exemption on to the tools it runs.
  return hook.source === ConfigSource.User && hook.type !== 'agent';
}
