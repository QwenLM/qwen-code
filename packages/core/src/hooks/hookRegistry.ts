/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookDefinition, HookConfig } from './types.js';
import {
  getHookKey,
  HookEventName,
  HooksConfigSource,
  HookType,
  HOOKS_CONFIG_FIELDS,
  isCommandHookArgs,
  isNonBlankHookCommand,
  onFailureNoEffectReason,
  withIf,
  withOnFailure,
} from './types.js';
import { hookIfProblem } from './hook-if-condition.js';
import {
  collectDisabledHookEntries,
  isHookDisabledByList,
  matchesHookIdentifier,
} from './hook-key.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';

const debugLogger = createDebugLogger('HOOK_REGISTRY');

/**
 * A command hook whose `args` is set but is not a list of strings. It is
 * skipped rather than run through the shell, which would split and expand
 * what its author wrote to be passed verbatim.
 */
export function hasInvalidCommandHookArgs(
  config: Record<string, unknown>,
): boolean {
  const args = config['args'];
  return (
    config['type'] === 'command' &&
    args !== undefined &&
    !isCommandHookArgs(args)
  );
}

/**
 * The identity the registry uses to spot a duplicate hook within one source,
 * event, matcher and `sequential` setting: the invocation for exec-form
 * commands (including the name when set), otherwise the hook's name,
 * otherwise its full command, URL, function id or prompt. Exported so a
 * listing read straight from settings collapses the same entries the registry
 * would.
 */
export function hookRegistryIdentity(
  config: HookConfig,
  eventName?: HookEventName,
): string {
  if (config.type === HookType.Command && isCommandHookArgs(config.args)) {
    return getHookKey(config, eventName);
  }
  return withIf(config, hookIdentityWithoutIf(config, eventName));
}

function hookIdentityWithoutIf(
  config: HookConfig,
  eventName?: HookEventName,
): string {
  if (config.type === HookType.Command) {
    const key = config.name || config.command || 'unknown-command';
    return eventName === undefined
      ? key
      : withOnFailure(config, key, eventName);
  }
  if (config.type === HookType.Http) {
    const key = config.name || config.url || 'unknown-url';
    return eventName === undefined
      ? key
      : withOnFailure(config, key, eventName);
  }
  if (config.name) return config.name;
  if (config.type === 'function')
    return (config as { id?: string }).id || 'unknown-function';
  if (config.type === 'prompt')
    return (config as { prompt?: string }).prompt || 'prompt-hook';
  return 'unknown-hook';
}

/**
 * Extension with hooks support
 */
export interface ExtensionWithHooks {
  isActive: boolean;
  hooks?: { [K in HookEventName]?: HookDefinition[] };
}

/**
 * Configuration interface for HookRegistry
 * This abstracts the Config dependency to make the registry more flexible
 */
export interface HookRegistryConfig {
  getProjectRoot(): string;
  isTrustedFolder(): boolean;
  getSystemHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined;
  getUserHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined;
  getProjectHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined;
  getExtensions(): ExtensionWithHooks[];
}

/**
 * Feedback emitter interface for warning/info messages
 */
export interface FeedbackEmitter {
  emitFeedback(type: 'warning' | 'info' | 'error', message: string): void;
}

/**
 * Hook registry entry with source information
 */
export interface HookRegistryEntry {
  config: HookConfig;
  source: HooksConfigSource;
  eventName: HookEventName;
  matcher?: string;
  sequential?: boolean;
  /** Declaring-group identifier shared by hooks in one `sequential: true` definition. */
  sequentialGroup?: string;
  enabled: boolean;
  /** Persistently disabled by settings, distinct from an in-memory toggle. */
  settingsDisabled?: boolean;
  /**
   * Identifier for ephemeral entries attached at runtime by a specific
   * subagent (via {@link HookRegistry.addAgentHooks}). Used by the matching
   * unregister callback to remove the entries when the subagent ends. Plain
   * (session/user/project/extension) entries leave this undefined.
   */
  agentScope?: string;
  owner?: Readonly<{ sessionId: string; agentId: string }>;
  isSourceTrusted?: () => boolean;
}

export interface AgentHookRegistration {
  owner: Readonly<{ sessionId: string; agentId: string }>;
  isSourceTrusted?: () => boolean;
}

/**
 * Hook registry that loads and validates hook definitions from multiple sources
 */
export class HookRegistry {
  private readonly config: HookRegistryConfig;
  private readonly feedbackEmitter?: FeedbackEmitter;
  private entries: HookRegistryEntry[] = [];
  /**
   * UNION of the `hooks.disabled` string lists across trusted settings scopes
   * (system, user, trusted project). Entries match a stable hook key or a
   * hook name.
   */
  private disabledHookEntries: ReadonlySet<string> = new Set();
  /** Project scopes only disable their own hooks, never user/system ones. */
  private projectDisabledHookEntries: ReadonlySet<string> = new Set();
  /**
   * Entries the settings themselves keep disabled (persistent list or
   * `enabled: false`), tracked by entry identity so two entries sharing a
   * name never collide and a reload's in-memory snapshot cannot re-enable
   * them.
   */
  private persistentlyDisabledEntries = new WeakSet<HookRegistryEntry>();

  constructor(config: HookRegistryConfig, feedbackEmitter?: FeedbackEmitter) {
    this.config = config;
    this.feedbackEmitter = feedbackEmitter;
  }

  /**
   * Initialize the registry by processing hooks from config
   */
  async initialize(): Promise<void> {
    this.entries = [];
    this.processHooksFromConfig();

    debugLogger.debug(
      `Hook registry initialized with ${this.entries.length} hook entries`,
    );
  }

  async reloadConfiguredHooks(): Promise<void> {
    const previousEntries = this.entries;
    const previousDisabledHookEntries = this.disabledHookEntries;
    const previousProjectDisabledHookEntries = this.projectDisabledHookEntries;
    const previousPersistentlyDisabledEntries =
      this.persistentlyDisabledEntries;
    // A disable that came from the settings (persistent list or
    // `enabled: false`) is not an in-memory toggle: snapshotting it would
    // keep the hook off after the list entry is removed.
    const enabledSnapshot = new Map(
      previousEntries
        .filter((entry) => !this.persistentlyDisabledEntries.has(entry))
        .map((entry) => [this.getHookStateKey(entry), entry.enabled]),
    );
    const previousNameCounts = new Map<string, number>();
    const enabledByName = new Map<
      string,
      { enabled: boolean; snapshotKey: string }
    >();
    for (const entry of previousEntries) {
      const name = entry.config.name;
      if (!name) continue;
      previousNameCounts.set(name, (previousNameCounts.get(name) ?? 0) + 1);
      if (!this.persistentlyDisabledEntries.has(entry)) {
        enabledByName.set(name, {
          enabled: entry.enabled,
          snapshotKey: this.getHookStateKey(entry),
        });
      }
    }
    const agentEntries = this.entries.filter(
      (entry) => entry.agentScope !== undefined,
    );

    try {
      this.entries = [...agentEntries];
      this.processHooksFromConfig();
      const currentNameCounts = new Map<string, number>();
      for (const entry of this.entries) {
        const name = entry.config.name;
        if (name) {
          currentNameCounts.set(name, (currentNameCounts.get(name) ?? 0) + 1);
        }
      }
      const restoredKeys = new Set<string>();
      for (const entry of this.entries) {
        const key = this.getHookStateKey(entry);
        // The settings' own disable (persistent list or `enabled: false`)
        // outranks the in-memory snapshot: a reload must not re-enable what
        // the user persistently switched off.
        if (this.persistentlyDisabledEntries.has(entry)) {
          restoredKeys.add(key);
          continue;
        }
        let enabled = enabledSnapshot.get(key);
        let restoredKey = key;
        const name = entry.config.name;
        if (
          enabled === undefined &&
          name &&
          previousNameCounts.get(name) === 1 &&
          currentNameCounts.get(name) === 1
        ) {
          // A unique named entry may be edited on disk; only sibling-free
          // name fallback preserves its state without collapsing siblings.
          const named = enabledByName.get(name);
          if (named) {
            enabled = named.enabled;
            restoredKey = named.snapshotKey;
          }
        }
        if (enabled !== undefined) {
          entry.enabled = enabled;
          restoredKeys.add(restoredKey);
        }
      }

      for (const [key, enabled] of enabledSnapshot) {
        if (!enabled && !restoredKeys.has(key)) {
          debugLogger.warn(
            `A previously disabled hook (key=${key}) did not match any entry ` +
              'after reload; its enabled state was not carried over. If the ' +
              'hook still exists, re-disable it by name.',
          );
        }
      }
    } catch (err) {
      this.entries = previousEntries;
      this.disabledHookEntries = previousDisabledHookEntries;
      this.projectDisabledHookEntries = previousProjectDisabledHookEntries;
      this.persistentlyDisabledEntries = previousPersistentlyDisabledEntries;
      throw err;
    }

    debugLogger.debug(
      `Hook registry reloaded with ${this.entries.length} hook entries`,
    );
  }

  /**
   * Get all hook entries for a specific event
   */
  getHooksForEvent(eventName: HookEventName): HookRegistryEntry[] {
    return this.entries
      .filter((entry) => entry.eventName === eventName && entry.enabled)
      .sort(
        (a, b) =>
          this.getSourcePriority(a.source) - this.getSourcePriority(b.source),
      );
  }

  /**
   * Get all registered hooks
   */
  getAllHooks(): HookRegistryEntry[] {
    return [...this.entries];
  }

  /** Trusted system/user scopes' persistent disable list. */
  getDisabledHookEntries(): ReadonlySet<string> {
    return this.disabledHookEntries;
  }

  /** Trusted project scope's disable list, valid only for project hooks. */
  getProjectDisabledHookEntries(): ReadonlySet<string> {
    return this.projectDisabledHookEntries;
  }

  /**
   * Append ephemeral hook entries scoped to a specific subagent. Used by
   * `SubagentManager` to wire the `hooks` field from a declarative agent
   * frontmatter into the live registry when the subagent spawns.
   *
   * The hooks are validated through the same per-definition pipeline as
   * session/user/project hooks (`processHookDefinition`), so a malformed
   * entry is logged and dropped instead of breaking the spawn. Returns an
   * unregister callback that removes exactly the entries added by this call;
   * the caller is responsible for invoking it when the subagent finishes.
   */
  addAgentHooks(
    hooks: { [K in HookEventName]?: HookDefinition[] },
    agentScope: string,
    registration: AgentHookRegistration,
  ): () => void {
    const before = this.entries.length;
    try {
      this.processHooksConfiguration(hooks, HooksConfigSource.Session, {
        agentScope,
      });
      for (const entry of this.entries.slice(before)) {
        entry.owner = Object.freeze({ ...registration.owner });
        entry.isSourceTrusted = registration.isSourceTrusted;
      }
    } catch (error) {
      this.entries.splice(before);
      throw error;
    }
    const addedCount = this.entries.length - before;
    debugLogger.debug(
      `Registered ${addedCount} ephemeral hook entries for agent scope "${agentScope}"`,
    );
    return () => {
      const sizeBefore = this.entries.length;
      this.entries = this.entries.filter(
        (entry) => entry.agentScope !== agentScope,
      );
      const removed = sizeBefore - this.entries.length;
      if (removed > 0) {
        debugLogger.debug(
          `Removed ${removed} ephemeral hook entries for agent scope "${agentScope}"`,
        );
      }
    };
  }

  /**
   * Enable or disable a specific hook in memory. Matches either the hook's
   * non-empty `name` or its stable hook key (`v1:<event>:<matcher>:<hash>`),
   * never a raw command string or URL.
   */
  setHookEnabled(hookNameOrKey: string, enabled: boolean): void {
    const matched = this.entries.filter((entry) =>
      matchesHookIdentifier(
        entry.config,
        entry.eventName,
        entry.matcher,
        hookNameOrKey,
      ),
    );
    const persistent = enabled
      ? matched.filter((entry) => this.persistentlyDisabledEntries.has(entry))
      : [];
    // Persisted settings outrank the in-memory switch in both directions,
    // not just during reload: enabling requires removing the settings entry.
    if (persistent.length > 0) {
      debugLogger.warn(
        `Refusing to enable ${persistent.length} persistently disabled hook(s) matching "${hookNameOrKey}"; remove their hooks.disabled entries or set enabled:true in settings, then reload.`,
      );
    }
    const updated = matched.filter(
      (entry) => !(enabled && this.persistentlyDisabledEntries.has(entry)),
    );
    for (const entry of updated) {
      entry.enabled = enabled;
    }

    if (updated.length > 0) {
      debugLogger.info(
        `${enabled ? 'Enabled' : 'Disabled'} ${updated.length} hook(s) matching "${hookNameOrKey}"`,
      );
    } else if (persistent.length === 0) {
      debugLogger.warn(
        `No hooks found matching "${hookNameOrKey}" to ${enabled ? 'enable' : 'disable'}. ` +
          'Identify a hook by its "name" or its stable hookKey (v1:<event>:<matcher>:<hash>).',
      );
    }
  }

  /**
   * Get hook name for display purposes (may be truncated for readability).
   */
  private getHookName(
    entry: HookRegistryEntry | { config: HookConfig },
  ): string {
    const config = entry.config;
    if (config.type === HookType.Command) {
      return config.name || config.command || 'unknown-command';
    }
    const identity = hookRegistryIdentity(config);
    // Truncate prompt identities for display
    if (!config.name && config.type === 'prompt') {
      return identity.length > 30 ? identity.slice(0, 30) + '...' : identity;
    }
    return identity;
  }

  private getHookStateKey(entry: HookRegistryEntry): string {
    return JSON.stringify([
      entry.eventName,
      entry.source,
      entry.agentScope ?? null,
      `key:${getHookKey(entry.config, entry.eventName)}`,
      entry.matcher ?? null,
      entry.sequential ?? null,
    ]);
  }

  /**
   * Process hooks from the config that was already loaded by the CLI
   */
  private processHooksFromConfig(): void {
    // System hooks, from the System and SystemDefaults settings files. Like
    // user hooks they load regardless of folder trust. Registration order does
    // not decide execution order: getHooksForEvent sorts by source priority
    // (Project, User, System, Extensions).
    const systemHooks = this.config.getSystemHooks();
    // Load user hooks (always available, regardless of folder trust)
    const userHooks = this.config.getUserHooks();
    // Load project hooks (only in explicitly trusted folders)
    // The config.getProjectHooks() already checks trust status internally
    const projectHooks = this.config.getProjectHooks();
    // Extension hooks are always loaded
    const extensions = this.config.getExtensions() || [];

    // Only settings scopes contribute to `hooks.disabled`. Extensions are not
    // a settings scope. Project entries apply only to project hooks: a repo
    // must not cross scope and silence an operator or installed command.
    this.disabledHookEntries = collectDisabledHookEntries([
      systemHooks,
      userHooks,
    ]);
    this.projectDisabledHookEntries = collectDisabledHookEntries([
      projectHooks,
    ]);
    this.persistentlyDisabledEntries = new WeakSet();

    if (systemHooks) {
      this.processHooksConfiguration(systemHooks, HooksConfigSource.System);
    }
    if (userHooks) {
      this.processHooksConfiguration(userHooks, HooksConfigSource.User);
    }
    if (projectHooks) {
      this.processHooksConfiguration(projectHooks, HooksConfigSource.Project);
    }
    for (const [index, extension] of extensions.entries()) {
      if (extension.isActive && extension.hooks) {
        this.processHooksConfiguration(
          extension.hooks,
          HooksConfigSource.Extensions,
          { sourceLabel: `extension config #${index + 1}` },
        );
      }
    }
  }

  /**
   * Process hooks configuration and add entries
   */
  private processHooksConfiguration(
    hooksConfig: { [K in HookEventName]?: HookDefinition[] },
    source: HooksConfigSource,
    {
      agentScope,
      sourceLabel = `${source} config`,
    }: { agentScope?: string; sourceLabel?: string } = {},
  ): void {
    for (const [eventName, definitions] of Object.entries(hooksConfig)) {
      if (HOOKS_CONFIG_FIELDS.includes(eventName)) {
        continue;
      }

      if (!this.isValidEventName(eventName)) {
        // Match Unicode code points so the limit cannot split a surrogate pair.
        const displayEvent = stripAnsiAndControl(eventName).replace(
          /^(.{60}).+/su,
          '$1...',
        );
        this.warn(
          `Hook event "${displayEvent}" from ${sourceLabel} is not supported and was skipped.`,
        );
        continue;
      }

      const location = `for ${eventName} from ${sourceLabel}`;
      if (!Array.isArray(definitions)) {
        this.warn(`Hooks ${location} must be a list and were skipped.`);
        continue;
      }

      for (const [index, definition] of definitions.entries()) {
        const sequentialGroup =
          definition?.sequential === true
            ? `${agentScope ?? source}:${sourceLabel}:${eventName}:${index}`
            : undefined;
        this.processHookDefinition(
          definition,
          eventName,
          source,
          `entry #${index + 1} ${location}`,
          agentScope,
          sequentialGroup,
        );
      }
    }
  }

  /**
   * Process a single hook definition
   */
  private processHookDefinition(
    definition: HookDefinition,
    eventName: HookEventName,
    source: HooksConfigSource,
    location: string,
    agentScope?: string,
    sequentialGroup?: string,
  ): void {
    if (
      !definition ||
      typeof definition !== 'object' ||
      !Array.isArray(definition.hooks)
    ) {
      this.warn(`Hook ${location} has no "hooks" list and was skipped.`);
      return;
    }

    for (const [index, hookConfig] of definition.hooks.entries()) {
      const where = `Hook #${index + 1} in ${location}`;
      if (!hookConfig || typeof hookConfig !== 'object') {
        this.warn(`${where} must be an object and was skipped.`);
        continue;
      }
      if (!this.validateHookConfig(hookConfig, eventName, where)) continue;

      const hookIdentity = hookRegistryIdentity(hookConfig, eventName);
      const hookName = this.getHookName({ config: hookConfig });

      // Check for duplicate hooks. `agentScope` participates in the key so
      // a per-agent hook does not get swallowed when an identical
      // session/user/project hook already exists, and so two concurrent
      // subagents declaring the same hook each keep their own copy.
      const isDuplicate = this.entries.some(
        (existing) =>
          existing.eventName === eventName &&
          existing.source === source &&
          existing.agentScope === agentScope &&
          hookRegistryIdentity(existing.config, eventName) === hookIdentity &&
          existing.matcher === definition.matcher &&
          existing.sequential === definition.sequential,
      );
      if (isDuplicate) {
        debugLogger.debug(
          `Skipping duplicate hook "${hookName}" for ${eventName} from ${source}`,
        );
        continue;
      }

      // Add source to hook config (only for command and http hooks)
      if (hookConfig.type !== 'function') {
        (hookConfig as { source?: HooksConfigSource }).source = source;
      }

      // The persistent disable list addresses settings hooks; ephemeral
      // per-agent entries are not settings and only honor their own switch.
      // A project disable never crosses out of its own source scope.
      const matchesDisabledList = (disabled: ReadonlySet<string>) =>
        isHookDisabledByList(
          hookConfig,
          eventName,
          definition.matcher,
          disabled,
        );
      const persistentlyDisabled =
        ('enabled' in hookConfig && hookConfig.enabled === false) ||
        (agentScope === undefined &&
          (matchesDisabledList(this.disabledHookEntries) ||
            (source === HooksConfigSource.Project &&
              matchesDisabledList(this.projectDisabledHookEntries))));
      const entry: HookRegistryEntry = {
        config: hookConfig,
        source,
        eventName,
        matcher: definition.matcher,
        sequential: definition.sequential,
        ...(sequentialGroup !== undefined ? { sequentialGroup } : {}),
        enabled: !persistentlyDisabled,
        ...(agentScope === undefined && persistentlyDisabled
          ? { settingsDisabled: true }
          : {}),
        ...(agentScope !== undefined ? { agentScope } : {}),
      };
      if (persistentlyDisabled && agentScope === undefined) {
        this.persistentlyDisabledEntries.add(entry);
      }
      this.entries.push(entry);
    }
  }

  /**
   * Validate a hook configuration
   */
  private validateHookConfig(
    config: HookConfig,
    eventName: HookEventName,
    where: string,
  ): boolean {
    const raw = config as unknown as Record<string, unknown>;
    if (
      !config.type ||
      !['command', 'http', 'function', 'prompt'].includes(config.type)
    ) {
      this.warn(
        `${where} has a missing or unsupported "type" and was skipped.`,
      );
      return false;
    }

    const requiredField = { command: 'command', http: 'url', prompt: 'prompt' }[
      config.type as 'command' | 'http' | 'prompt'
    ];
    if (requiredField && !raw[requiredField]) {
      this.warn(`${where} has no "${requiredField}" and was skipped.`);
      return false;
    }

    if (config.type === 'function' && typeof config.callback !== 'function') {
      this.warn(`${where} has no valid "callback" and was skipped.`);
      return false;
    }

    if (hasInvalidCommandHookArgs(raw)) {
      this.warn(
        `${where} has an "args" that is not a list of strings and was skipped.`,
      );
      return false;
    }
    if (config.type === HookType.Command && config.args !== undefined) {
      if (!isNonBlankHookCommand(config.command)) {
        this.warn(
          `${where} has a non-string or blank "command" for exec form and was skipped.`,
        );
        return false;
      }
      if (/\s/.test(config.command) && !/[\\/]/.test(config.command)) {
        this.warn(
          `${where} sets "args", so its "command" must name one executable, but it contains a space and will not be found. Move the arguments into "args".`,
        );
      }
    }

    if (raw['enabled'] !== undefined && typeof raw['enabled'] !== 'boolean') {
      this.warn(`${where} has an "enabled" that is not a boolean; ignored.`);
    }

    const onFailure = raw['onFailure'];
    if (
      onFailure !== undefined &&
      onFailure !== 'continue' &&
      onFailure !== 'block'
    ) {
      this.warn(
        `${where} has an "onFailure" that is not "continue" or "block"; ignored.`,
      );
    }
    const noEffectOn =
      onFailure === 'block'
        ? onFailureNoEffectReason(config, eventName)
        : undefined;
    if (noEffectOn) {
      this.warn(
        `${where} sets "onFailure", which has no effect on ${noEffectOn}; ignored.`,
      );
    }

    const ifProblem =
      config.type === HookType.Function
        ? undefined
        : hookIfProblem(raw['if'], eventName);
    if (ifProblem === 'invalid') {
      this.warn(
        `${where} has an "if" that is not a permission rule such as "Bash(git *)"; ignored.`,
      );
    }
    if (ifProblem === 'event') {
      this.warn(
        `${where} sets "if", which is only evaluated on tool events; this hook never runs.`,
      );
    }

    const ignored = Object.entries({
      asyncRewake: false,
      once: false,
    })
      .filter(
        ([field, noOp]) =>
          raw[field] !== undefined &&
          raw[field] !== noOp &&
          !(field === 'once' && config.type === 'http'),
      )
      .map(([field]) => `"${field}"`);
    if (ignored.length > 0) {
      this.warn(
        `${where} sets ${ignored.join(', ')}, which Qwen Code does not support yet; ignored.`,
      );
    }

    return true;
  }

  private warn(message: string): void {
    debugLogger.warn(message);
    this.feedbackEmitter?.emitFeedback('warning', message);
  }

  /**
   * Check if an event name is valid
   */
  private isValidEventName(eventName: string): eventName is HookEventName {
    const validEventNames: string[] = Object.values(HookEventName);
    return validEventNames.includes(eventName);
  }

  /**
   * Get source priority (lower number = higher priority)
   */
  private getSourcePriority(source: HooksConfigSource): number {
    switch (source) {
      case HooksConfigSource.Project:
        return 1;
      case HooksConfigSource.User:
        return 2;
      case HooksConfigSource.System:
        return 3;
      case HooksConfigSource.Extensions:
        return 4;
      default:
        return 999;
    }
  }
}
