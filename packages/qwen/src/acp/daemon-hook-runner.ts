/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigSource, HookRunner, type Config } from '@qwen-code/core';
import { verifySkillHookForDispatch } from './daemon-skill-hook-trust.js';
import {
  evaluateProjectHooksRuntimeStateSync,
  getProjectHooksRuntimeState,
  resolveSessionWorkspaceRoot,
} from './ext/workspace-hooks-control.js';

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
 * hooks stay off unless explicitly approved via hookApprovals.json, and so do
 * the hooks of agents and skills, which may come from the project.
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
    const [hookConfig, eventName] = args;
    const entry = this.findEntry(hookConfig);
    if (entry?.source === ConfigSource.Project) {
      if (hookConfig.type === 'agent') {
        return super.executeHook(...args);
      }
      // Re-evaluate against disk when the session has a workspace root so
      // external hookApprovals.json edits (e.g. CLI /hooks reject) take effect
      // on the next hook execution; fall back to injected state for mocks.
      const state = resolveSessionWorkspaceRoot(this.session)
        ? evaluateProjectHooksRuntimeStateSync(this.session)
        : (getProjectHooksRuntimeState(this.session) ?? 'default');
      if (state === 'suppressed') {
        return Promise.resolve({
          hookConfig,
          eventName,
          success: false,
          error: new Error(
            'Security: Blocked execution of unapproved or rejected project hook in untrusted folder',
          ),
          duration: 0,
        });
      }
      if (state === 'approved') {
        return this.exempt.executeHook(...args);
      }
    }
    if (!entry) {
      const skillCheck = verifySkillHookForDispatch(
        this.session,
        String(eventName),
        hookConfig,
      );
      if (!skillCheck.allowed) {
        return Promise.resolve({
          hookConfig,
          eventName,
          success: false,
          error: new Error(skillCheck.reason),
          duration: 0,
        });
      }
    }
    return this.isExempt(hookConfig, entry?.source)
      ? this.exempt.executeHook(...args)
      : super.executeHook(...args);
  }

  private findEntry(hook: HookConfig) {
    // Not hook.source, which the author of an agent or a skill could write.
    return this.session
      .getHookSystem()
      ?.getAllHooks()
      .find(({ config }) => config === hook);
  }

  private isExempt(hook: HookConfig, source?: ConfigSource): boolean {
    // An agent hook would hand the exemption on to the tools it runs.
    if (hook.type === 'agent') return false;
    return source !== undefined && EXEMPT_SOURCES.includes(source);
  }
}
