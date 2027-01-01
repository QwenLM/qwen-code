/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import { isHookDisabledByList } from './hook-key.js';
import type {
  CommandHookConfig,
  HttpHookConfig,
  FunctionHookConfig,
  FunctionHookCallback,
  HookConfig,
  HookExecutionResult,
  HookEventName,
} from './types.js';
import { HookType } from './types.js';
import type { SkillHookPin } from './skill-hook-trust.js';
import { getHookMatcherTarget, getToolMatcherTargets } from './hookPlanner.js';
import { matchesHookPattern } from './hook-matcher.js';

const debugLogger = createDebugLogger('SESSION_HOOKS_MANAGER');

function isToolMatcherEvent(event: HookEventName): boolean {
  return getHookMatcherTarget(event)?.kind === 'toolName';
}

/**
 * Generate a unique hook ID
 */
function generateHookId(): string {
  return `session_hook_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Session hook entry with matcher and configuration
 */
export interface SessionHookEntry {
  skillPin?: SkillHookPin;
  hookId: string;
  eventName: HookEventName;
  matcher: string;
  config: HookConfig;
  sequential?: boolean;
  /** Optional skill root path for skill-scoped hooks */
  skillRoot?: string;
  /**
   * Registered from repository-controlled configuration — a project
   * skill's frontmatter — and therefore executed only while the folder is
   * trusted: the event handler re-reads `Config.isTrustedFolder()` at fire
   * time, so a trust revoked mid-session silences the hook without a
   * restart, and a trust granted again lets it fire.
   */
  trustGated?: boolean;
  /** Removed after its first successful run (skill frontmatter `once`). */
  once?: boolean;
}

/**
 * Session hooks storage per session
 */
interface SessionHooksStorage {
  hooks: Map<HookEventName, SessionHookEntry[]>;
}

/**
 * Session Hooks Manager - manages hooks registered at runtime for specific sessions
 * Used primarily for SDK integration where hooks are registered programmatically
 */
export class SessionHooksManager {
  private readonly sessions: Map<string, SessionHooksStorage> = new Map();
  private disabledHookEntries: ReadonlySet<string> = new Set();
  private projectDisabledHookEntries: ReadonlySet<string> = new Set();

  constructor(private readonly onHooksChanged?: (sessionId: string) => void) {}

  /** Share the trusted settings scopes' disable lists with execution paths. */
  setDisabledHookEntries(
    disabled: ReadonlySet<string>,
    projectDisabled = disabled,
  ): void {
    this.disabledHookEntries = disabled;
    this.projectDisabledHookEntries = projectDisabled;
  }

  /**
   * Get or create session storage
   */
  private getSessionStorage(sessionId: string): SessionHooksStorage {
    let storage = this.sessions.get(sessionId);
    if (!storage) {
      storage = { hooks: new Map() };
      this.sessions.set(sessionId, storage);
    }
    return storage;
  }

  /**
   * Add a function hook for a session
   * @param sessionId Session ID
   * @param event Hook event name
   * @param matcher Matcher pattern (e.g., 'Bash', '*', 'Write|Edit', or regex)
   * @param callback Function callback to execute
   * @param errorMessage Error message to display on failure
   * @param options Additional options
   * @returns Hook ID for later removal
   */
  addFunctionHook(
    sessionId: string,
    event: HookEventName,
    matcher: string,
    callback: FunctionHookCallback,
    errorMessage: string,
    options?: {
      timeout?: number;
      id?: string;
      name?: string;
      description?: string;
      statusMessage?: string;
      onHookSuccess?: (result: HookExecutionResult) => void;
      skillRoot?: string;
    },
  ): string {
    const hookId = options?.id || generateHookId();

    const config: FunctionHookConfig = {
      type: HookType.Function,
      id: hookId,
      name: options?.name,
      description: options?.description,
      timeout: options?.timeout,
      callback,
      errorMessage,
      statusMessage: options?.statusMessage,
      onHookSuccess: options?.onHookSuccess,
    };

    const entry: SessionHookEntry = {
      hookId,
      eventName: event,
      matcher,
      config,
      skillRoot: options?.skillRoot,
    };

    const storage = this.getSessionStorage(sessionId);
    const eventHooks = storage.hooks.get(event) || [];
    eventHooks.push(entry);
    storage.hooks.set(event, eventHooks);
    this.onHooksChanged?.(sessionId);

    debugLogger.debug(
      `Added function hook ${hookId} for session ${sessionId} on event ${event}`,
    );

    return hookId;
  }

  /**
   * Add a command or HTTP hook for a session
   * @param sessionId Session ID
   * @param event Hook event name
   * @param matcher Matcher pattern
   * @param hook Hook configuration (command or HTTP)
   * @param options Additional options
   */
  addSessionHook(
    sessionId: string,
    event: HookEventName,
    matcher: string,
    hook: CommandHookConfig | HttpHookConfig,
    options?: {
      sequential?: boolean;
      skillRoot?: string;
      trustGated?: boolean;
      skillPin?: SkillHookPin;
      once?: boolean;
      beforeHookId?: string;
    },
  ): string {
    const hookId = generateHookId();

    const entry: SessionHookEntry = {
      hookId,
      eventName: event,
      matcher,
      config: hook,
      sequential: options?.sequential,
      skillRoot: options?.skillRoot,
      ...(options?.trustGated ? { trustGated: true } : {}),
      ...(options?.skillPin && { skillPin: options.skillPin }),
      ...(options?.once ? { once: true } : {}),
    };

    const storage = this.getSessionStorage(sessionId);
    const eventHooks = storage.hooks.get(event) || [];
    const before = options?.beforeHookId;
    const index =
      before === undefined
        ? -1
        : eventHooks.findIndex((hook) => hook.hookId === before);
    if (index === -1) eventHooks.push(entry);
    else eventHooks.splice(index, 0, entry);
    storage.hooks.set(event, eventHooks);
    this.onHooksChanged?.(sessionId);

    debugLogger.debug(
      `Added session hook ${hookId} for session ${sessionId} on event ${event}`,
    );

    return hookId;
  }

  /**
   * Remove a function hook by ID
   * @param sessionId Session ID
   * @param event Hook event name
   * @param hookId Hook ID to remove
   * @returns True if hook was found and removed
   */
  removeFunctionHook(
    sessionId: string,
    event: HookEventName,
    hookId: string,
  ): boolean {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return false;
    }

    const eventHooks = storage.hooks.get(event);
    if (!eventHooks) {
      return false;
    }

    const index = eventHooks.findIndex((entry) => entry.hookId === hookId);
    if (index === -1) {
      return false;
    }

    eventHooks.splice(index, 1);
    this.onHooksChanged?.(sessionId);
    debugLogger.debug(
      `Removed hook ${hookId} from session ${sessionId} on event ${event}`,
    );

    return true;
  }

  /**
   * Remove a hook by ID (searches all events)
   * @param sessionId Session ID
   * @param hookId Hook ID to remove
   * @returns True if hook was found and removed
   */
  removeHook(sessionId: string, hookId: string): boolean {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return false;
    }

    for (const [event, eventHooks] of storage.hooks.entries()) {
      const index = eventHooks.findIndex((entry) => entry.hookId === hookId);
      if (index !== -1) {
        eventHooks.splice(index, 1);
        this.onHooksChanged?.(sessionId);
        debugLogger.debug(
          `Removed hook ${hookId} from session ${sessionId} on event ${event}`,
        );
        return true;
      }
    }

    return false;
  }

  /**
   * Get all executable (enabled) hooks for a session and event.
   * Listings read {@link getAllSessionHooks} instead so disabled session
   * hooks remain visible.
   * @param sessionId Session ID
   * @param event Hook event name
   * @returns Array of enabled session hook entries
   */
  getHooksForEvent(
    sessionId: string,
    event: HookEventName,
  ): SessionHookEntry[] {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return [];
    }

    const checked = new Map<SkillHookPin, boolean>();
    return (storage.hooks.get(event) || []).filter((entry) => {
      if (this.isSessionHookDisabledBySettings(entry)) return false;
      const pin = entry.skillPin;
      if (!pin) return true;
      if (!checked.has(pin)) checked.set(pin, pin.unchanged());
      return checked.get(pin);
    });
  }

  /** Whether settings switched this runtime hook off (including enabled:false). */
  isSessionHookDisabledBySettings(entry: SessionHookEntry): boolean {
    if ('enabled' in entry.config && entry.config.enabled === false) {
      return true;
    }
    if (
      isHookDisabledByList(
        entry.config,
        entry.eventName,
        entry.matcher,
        this.disabledHookEntries,
      )
    ) {
      return true;
    }
    // Only repo-controlled/session trusted entries are affected by a project
    // scope disable. It cannot cross scope and silence ordinary user ones.
    return (
      entry.trustGated === true &&
      isHookDisabledByList(
        entry.config,
        entry.eventName,
        entry.matcher,
        this.projectDisabledHookEntries,
      )
    );
  }

  /**
   * Returns true when any session (or just `sessionId`, when provided) has at
   * least one enabled hook registered for `event`. Used as the fast-path skip
   * check by the turn engine so it knows to actually fire the event for
   * session-scoped hooks, such as a skill's.
   */
  hasHooksForEvent(event: HookEventName, sessionId?: string): boolean {
    if (sessionId !== undefined) {
      const storage = this.sessions.get(sessionId);
      return (storage?.hooks.get(event) || []).some(
        (entry) => !this.isSessionHookDisabledBySettings(entry),
      );
    }
    for (const storage of this.sessions.values()) {
      if (
        (storage.hooks.get(event) || []).some(
          (entry) => !this.isSessionHookDisabledBySettings(entry),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get hooks that match a specific tool/target
   * @param sessionId Session ID
   * @param event Hook event name
   * @param target Target to match (e.g., tool name)
   * @returns Array of matching hook entries
   */
  getMatchingHooks(
    sessionId: string,
    event: HookEventName,
    target: string,
  ): SessionHookEntry[] {
    const hooks = this.getHooksForEvent(sessionId, event);

    const aliases = isToolMatcherEvent(event)
      ? getToolMatcherTargets(target)
      : undefined;
    return hooks.filter((entry) =>
      matchesHookPattern(entry.matcher, target, { aliases }),
    );
  }

  /**
   * Check if a session has any hooks registered
   * @param sessionId Session ID
   * @returns True if session has hooks
   */
  hasSessionHooks(sessionId: string): boolean {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return false;
    }

    for (const eventHooks of storage.hooks.values()) {
      if (eventHooks.length > 0) {
        return true;
      }
    }

    return false;
  }

  /**
   * Clear all hooks for a session
   * @param sessionId Session ID
   */
  clearSessionHooks(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.onHooksChanged?.(sessionId);
    debugLogger.debug(`Cleared all hooks for session ${sessionId}`);
  }

  /**
   * Get all session IDs with registered hooks
   */
  getActiveSessions(): string[] {
    return Array.from(this.sessions.keys());
  }

  /**
   * Get hook count for a session
   */
  getHookCount(sessionId: string): number {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return 0;
    }

    let count = 0;
    for (const eventHooks of storage.hooks.values()) {
      count += eventHooks.length;
    }
    return count;
  }

  /**
   * Get all hooks for a session across all events
   * @param sessionId Session ID
   * @returns Array of all session hook entries
   */
  getAllSessionHooks(sessionId: string): SessionHookEntry[] {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return [];
    }

    const allHooks: SessionHookEntry[] = [];
    for (const eventHooks of storage.hooks.values()) {
      allHooks.push(...eventHooks);
    }
    return allHooks;
  }
}

/**
 * Returns true when `manager` has at least one session hook for `sessionId`
 * that is not switched off by per-hook `enabled: false` or `hooks.disabled`.
 * Accepts partial test doubles that implement only `getAllSessionHooks`.
 */
export function hasExecutableSessionHooks(
  manager:
    | (Pick<SessionHooksManager, 'getAllSessionHooks'> &
        Partial<Pick<SessionHooksManager, 'isSessionHookDisabledBySettings'>>)
    | undefined,
  sessionId: string,
): boolean {
  if (!manager) {
    return false;
  }
  return manager.getAllSessionHooks(sessionId).some((entry) => {
    if (
      entry?.config &&
      'enabled' in entry.config &&
      entry.config.enabled === false
    ) {
      return false;
    }
    return !manager.isSessionHookDisabledBySettings?.(entry);
  });
}

/**
 * Returns true when `config` currently has any enabled host hook (either in
 * the registry or registered for the active session).
 */
export function hasEnabledHostHooks(config: {
  getDisableAllHooks?: () => boolean;
  getSessionId: () => string;
  getHookSystem?: () =>
    | {
        getRegistry(): { getAllHooks(): Array<{ enabled: boolean }> };
        getSessionHooksManager(): Pick<
          SessionHooksManager,
          'getAllSessionHooks'
        > &
          Partial<Pick<SessionHooksManager, 'isSessionHookDisabledBySettings'>>;
      }
    | undefined;
}): boolean {
  if (config.getDisableAllHooks?.()) {
    return false;
  }
  const hookSystem = config.getHookSystem?.();
  if (!hookSystem) {
    return false;
  }
  return (
    hookSystem
      .getRegistry()
      .getAllHooks()
      .some((entry) => entry.enabled) ||
    hasExecutableSessionHooks(
      hookSystem.getSessionHooksManager(),
      config.getSessionId(),
    )
  );
}
