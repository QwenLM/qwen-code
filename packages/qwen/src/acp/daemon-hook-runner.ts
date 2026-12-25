/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigSource, HookRunner, type Config } from '@qwen-code/core';

type HookConfig = Parameters<HookRunner['executeHook']>[0];

// System hooks are the kernel's and this product's own, such as the goal loop
// and the daemon's tool guard.
const EXEMPT_SOURCES: readonly ConfigSource[] = [
  ConfigSource.System,
  ConfigSource.User,
  ConfigSource.Plugins,
];

/**
 * In an untrusted folder the kernel refuses to run any hook of an interactive
 * session. That would drop the daemon's tool guard, which is a hook, the goal
 * loop, and the hooks of the user and their plugins, which 0.x runs. Project
 * hooks stay off, and so do the hooks of agents and skills, which may come from
 * the project.
 */
export class DaemonHookRunner extends HookRunner {
  private readonly exempt: HookRunner;

  constructor(private readonly session: Config) {
    super(session);
    this.exempt = new HookRunner(
      Object.create(session, { isTrustedFolder: { value: () => true } }),
    );
  }

  override executeHook(
    ...args: Parameters<HookRunner['executeHook']>
  ): ReturnType<HookRunner['executeHook']> {
    return this.isExempt(args[0])
      ? this.exempt.executeHook(...args)
      : super.executeHook(...args);
  }

  private isExempt(hook: HookConfig): boolean {
    // An agent hook would hand the exemption on to the tools it runs.
    if (hook.type === 'agent') return false;
    // Not hook.source, which the author of an agent or a skill could write.
    const entry = this.session
      .getHookSystem()
      ?.getAllHooks()
      .find(({ config }) => config === hook);
    return entry !== undefined && EXEMPT_SOURCES.includes(entry.source);
  }
}
