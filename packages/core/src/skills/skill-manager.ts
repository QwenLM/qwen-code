/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import * as os from 'os';
import { watch as watchFs } from 'chokidar';
import {
  acquireSharedSkillWatcher,
  type SharedSkillWatcherLease,
  type SkillWatcherAcquirer,
} from './shared-skill-watcher.js';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import type {
  SkillConfig,
  SkillLevel,
  ListSkillsOptions,
  SkillValidationResult,
  SkillHooksSettings,
} from './types.js';
import {
  SkillError,
  SkillErrorCode,
  parseAllowedToolsField,
  parseMcpServersField,
  parseModelField,
  parsePathsField,
  parseUserInvocableField,
  qualifySkillName,
  validateSkillName,
} from './types.js';
import type { Config } from '../config/config.js';
import { parsePriorityField, validateConfig } from './skill-load.js';
import { validateSymlinkTarget } from './symlinkScope.js';
import {
  SkillActivationRegistry,
  splitConditionalSkills,
} from './skill-activation.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isNodeError } from '../utils/errors.js';
import { normalizeContent } from '../utils/textUtils.js';
import { expandHomeDir, isSubpath } from '../utils/paths.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import { findGitRoot } from '../utils/gitUtils.js';
import { isLinkedWorktreeOfBase } from '../utils/workspace-artifact-path.js';
import { extractWorktreeFromPath } from '../utils/worktree-root.js';
import { discoverWorkspaceSkills } from './workspace-discovery-cache.js';
import {
  BUNDLED_SKILLS_MANIFEST_FILENAME,
  bindSkillBodyErrorHandler,
  cloneSkillConfig,
  ensureSkillBodyLoaded,
  materializeBundledSkillFromManifest,
  parseBundledSkillsManifest,
} from './bundled-skills-manifest.js';
import {
  QWEN_DIR,
  SKILL_PROVIDER_CONFIG_DIRS,
  Storage,
} from '../config/storage.js';
import {
  HookEventName,
  HookType,
  isNonBlankHookCommand,
  type HookDefinition,
  type CommandHookConfig,
  type HttpHookConfig,
  type HookOnFailure,
} from '../hooks/types.js';
import { hasInvalidCommandHookArgs } from '../hooks/hookRegistry.js';
import {
  autofixPrWatchGate,
  hasConfirmedWatch,
  hasRecordedWatchTask,
  isBundledAutofixPr,
  watchStateConfirmsTask,
} from '../tools/autofix-pr-grants.js';
import { isBundledAutofixCi } from '../tools/skill-utils.js';

const debugLogger = createDebugLogger('SKILL_MANAGER');
const SKILLS_CONFIG_DIR = 'skills';
const SKILL_MANIFEST_FILE = 'SKILL.md';

// Skills have a fixed layout (<skill-name>/SKILL.md), so depth 2 is enough to
// detect any change. This keeps chokidar out of heavy subtrees like node_modules
// that would otherwise exhaust file descriptors (see #3289).
export const WATCHER_MAX_DEPTH = 2;

// Reject special file types (sockets, FIFOs, devices) that cannot be watched
// and would error with EOPNOTSUPP, plus .git directories.
export function watcherIgnored(
  filePath: string,
  stats?: fsSync.Stats,
): boolean {
  if (stats && !stats.isFile() && !stats.isDirectory()) return true;
  return filePath.split(path.sep).includes('.git');
}

/**
 * Manages skill configurations stored as directories containing SKILL.md files.
 * Provides discovery, parsing, validation, and caching for skills.
 */
export interface ProjectSkillsAnchorConfig {
  getProjectRoot(): string;
  storage?: {
    getProjectRoot?: () => string;
  };
  getWorktreeRoot?: () => string | undefined;
}

function isStrictAncestorOfWorkspace(
  candidate: string,
  workspaceRoot: string,
): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedWorkspace = path.resolve(workspaceRoot);
  return (
    resolvedCandidate !== resolvedWorkspace &&
    isSubpath(resolvedCandidate, resolvedWorkspace)
  );
}

/**
 * Resolve the canonical root for project-level skills (both discovery/activation
 * readers and auto-skill writers/curators): the bound workspace storage root,
 * except inside a worktree-isolated session where skills stay working-tree state
 * without ever climbing to a strict ancestor above the bound workspace.
 */
export function resolveProjectSkillsAnchorRoot(
  config: ProjectSkillsAnchorConfig,
): string {
  const sessionRoot = config.getProjectRoot();
  const workspaceRoot = config.storage?.getProjectRoot?.() ?? sessionRoot;
  // Worktrees are created under the repository top level, which is an
  // ancestor of the bound workspace when a session binds a subdirectory.
  const repoRoot = findGitRoot(workspaceRoot) ?? workspaceRoot;
  try {
    // A session can be rooted in a subdirectory of the checkout, so the
    // enclosing worktree has to be located by walking up from `sessionRoot`
    // instead of testing `sessionRoot` alone.
    let cursor = sessionRoot;
    for (;;) {
      // A registered worktree may be checked out anywhere inside the
      // repository, so the configured `worktree.root` shape alone cannot
      // identify one; the `.git` file git marks a linked checkout with can.
      // Never climb to a strict ancestor above `workspaceRoot` (e.g. a planted
      // `.git` above a bound workspace that happens to sit inside a
      // `.qwen/worktrees/<slug>` path), while preserving sibling worktrees
      // created under `repoRoot` for a subdirectory workspace.
      if (
        isLinkedWorktreeOfBase(cursor, repoRoot) &&
        !isStrictAncestorOfWorkspace(cursor, workspaceRoot)
      ) {
        return cursor;
      }
      const configured = extractWorktreeFromPath(
        cursor,
        config.getWorktreeRoot?.(),
        repoRoot,
      );
      if (
        configured &&
        !isStrictAncestorOfWorkspace(configured.worktreePath, workspaceRoot)
      ) {
        return configured.worktreePath;
      }
      const parent = path.dirname(cursor);
      // Stop at the bound workspace: `repoRoot` comes from the same untrusted
      // ancestor probe, so it must not define where the walk may reach.
      if (parent === cursor || !isSubpath(workspaceRoot, parent)) {
        return workspaceRoot;
      }
      cursor = parent;
    }
  } catch (error) {
    // `worktree.root` reaches Config unvalidated, so a malformed value must
    // not turn skill discovery into a startup failure.
    debugLogger.debug(
      `Invalid worktree.root, anchoring project skills at ${workspaceRoot}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return workspaceRoot;
  }
}

export class SkillManager {
  private skillsCache: Map<SkillLevel, SkillConfig[]> | null = null;
  // Listeners may be sync or async; the type matches `addChangeListener`
  // so future async listeners get checked instead of relying on the
  // `Promise.resolve().then(listener)` runtime adapter to swallow the
  // mismatch silently.
  private readonly changeListeners: Set<
    (options?: { throwOnError?: boolean }) => void | Promise<void>
  > = new Set();
  // One-shot signal: when true, the *next* `notifyChangeListeners()` run
  // will tell `slashCommandProcessor`'s reload-listener (and any other
  // opt-in consumer) that an external reload is about to be redundant —
  // the dialog has already orchestrated `reloadCommands()` itself, so a
  // listener-driven second reload would be a wasted CommandService
  // rebuild. Consumed exactly once. See `notifyConfigChanged` &
  // `slashCommandProcessor.ts:416`.
  private slashReloadSuppressed = false;
  private parseErrors: Map<string, SkillError> = new Map();
  private discoveryHasErrors = false;
  private discoveryHasReadErrors = false;
  private readonly watchers: Map<string, SharedSkillWatcherLease> = new Map();
  private watchStarted = false;
  private watchGeneration = 0;
  private refreshTimer: NodeJS.Timeout | null = null;
  private readonly bundledSkillsDir: string;
  private activationRegistry: SkillActivationRegistry | null = null;

  constructor(
    private readonly config: Config,
    private readonly acquireWatcher: SkillWatcherAcquirer = acquireSharedSkillWatcher,
  ) {
    // Anchor the bundled skills directory at the on-disk sibling of
    // `cli.js` (i.e. `dist/bundled/`, populated by `copy_bundle_assets.js`).
    // See `resolveBundleDir` for the rationale behind stripping a trailing
    // `chunks/` segment when this module is hoisted into a shared esbuild
    // chunk.
    this.bundledSkillsDir = path.join(
      resolveBundleDir(import.meta.url),
      'bundled',
    );
  }

  /**
   * Adds a listener that will be called when skills change. Listeners may
   * return a Promise, which `notifyChangeListeners` will await before
   * resolving — callers (e.g. `matchAndActivateByPath`) can therefore wait
   * for downstream consumers like `SkillTool.refreshSkills()` to apply the
   * updated state before continuing.
   * @returns A function to remove the listener.
   */
  addChangeListener(
    listener: (options?: { throwOnError?: boolean }) => void | Promise<void>,
  ): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Public re-entry into the change-listener pipeline for non-disk events,
   * specifically when the user toggles `skills.disabled` via the
   * `/skills` dialog. The underlying
   * `SKILL.md` files have not changed, so `refreshCache` is unnecessary —
   * we just need every consumer (`SkillTool.refreshSkills`, the slash
   * command list reload bridged in `slashCommandProcessor`) to re-read its
   * derived state with the updated disabled set.
   *
   * Returns when every listener has either resolved or hit its 30s
   * timeout, matching the disk-change path's semantics.
   */
  async notifyConfigChanged(): Promise<void> {
    await this.notifyChangeListeners();
  }

  /**
   * Tell the next `notifyChangeListeners()` (typically via
   * `notifyConfigChanged`) that callers which would otherwise reload the
   * slash-command surface as a side effect should skip it — the caller has
   * already done that work explicitly. One-shot: consumed by the next
   * `consumeSlashReloadSuppression()` and reset to `false`.
   *
   * Used by the `/skills` dialog: it calls `reloadCommands()` BEFORE
   * `notifyConfigChanged()` to enforce the provider-registration ordering
   * that `SkillTool.refreshSkills` depends on. Without this signal, the
   * `slashCommandProcessor` change-listener would trigger a second
   * `reloadCommands()` (one awaited by the dialog, one orphaned by the
   * fire-and-forget listener), doubling CommandService rebuild cost per
   * save. Listeners that DON'T reload commands are unaffected — they
   * still fire normally.
   */
  suppressNextSlashReload(): void {
    this.slashReloadSuppressed = true;
  }

  /**
   * Read-and-clear: returns `true` exactly once if the suppression flag
   * was set, then resets it. Listeners that opt into respecting the
   * signal call this in their handler.
   */
  consumeSlashReloadSuppression(): boolean {
    if (this.slashReloadSuppressed) {
      this.slashReloadSuppressed = false;
      return true;
    }
    return false;
  }

  /**
   * Notifies all registered change listeners and awaits any returned
   * promises. Sync listeners resolve immediately; async listeners (e.g.
   * `SkillTool.refreshSkills`) hold the activation pipeline until their
   * downstream validation state is refreshed, so by the time the inline
   * activation reminder is appended the runtime already accepts the newly
   * activated skill.
   *
   * Listeners run in parallel via `Promise.allSettled`. They're
   * independent reads (each rebuilds its own derived state from the
   * shared registry); serializing them used to make `matchAndActivateByPaths`
   * scale linearly with the number of registered listeners — a real
   * cost since per-subagent SkillTool instances each register one.
   * `allSettled` (not `Promise.all`) so a single listener throwing
   * still lets the others finish.
   */
  private async notifyChangeListeners(options?: {
    throwOnError?: boolean;
  }): Promise<void> {
    // Cap each listener at 30s. Without this, a hung listener (e.g.
    // `SkillTool.refreshSkills` blocked on a slow skill reload) would
    // permanently stall
    // `matchAndActivateByPaths` and `refreshCache`. The activation
    // registry itself has already been mutated synchronously in the
    // caller, so dropping a slow listener after the timeout is the
    // best-effort behavior — the listener can still finish later, it
    // just no longer holds up the activation reminder.
    const TIMEOUT_MS = 30_000;
    const withTimeout = (p: Promise<unknown>): Promise<unknown> => {
      // Capture the timer handle in the outer scope so the `.finally`
      // can clear it once the race settles. Without the clear, every
      // listener-wins-the-race case leaves a 30s pending timer behind:
      // `unref()` keeps it from blocking process exit but vitest's
      // open-handle diagnostic and any tooling that snapshots the active
      // handle set still see the pile-up under high-frequency activation.
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(
          () => reject(new Error(`listener timeout after ${TIMEOUT_MS}ms`)),
          TIMEOUT_MS,
        );
        if (
          typeof timerId === 'object' &&
          timerId !== null &&
          'unref' in timerId
        ) {
          (timerId as { unref: () => void }).unref();
        }
      });
      return Promise.race([p, timeoutPromise]).finally(() => {
        if (timerId !== undefined) clearTimeout(timerId);
      });
    };
    const results = await Promise.allSettled(
      Array.from(this.changeListeners).map((listener) =>
        withTimeout(
          Promise.resolve().then(() =>
            options ? listener(options) : listener(),
          ),
        ),
      ),
    );
    const errors: unknown[] = [];
    for (const result of results) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
        debugLogger.warn(
          'Skill change listener threw an error:',
          result.reason,
        );
      }
    }
    if (options?.throwOnError && errors.length > 0) {
      throw new AggregateError(errors, 'Skill change listeners failed.');
    }
  }

  /**
   * Gets any parse errors that occurred during skill loading.
   * @returns Map of skill paths to their parse errors.
   */
  getParseErrors(): Map<string, SkillError> {
    return new Map(this.parseErrors);
  }

  /**
   * Lists all available skills.
   *
   * @param options - Filtering options
   * @returns Array of skill configurations
   */
  async listSkills(options: ListSkillsOptions = {}): Promise<SkillConfig[]> {
    debugLogger.debug(
      `Listing skills${options.level ? ` at level: ${options.level}` : ''}${options.force ? ' (forced refresh)' : ''}`,
    );
    // Check if we should use cache or force refresh
    const shouldUseCache = !options.force && this.skillsCache !== null;

    // Initialize cache if it doesn't exist or we're forcing a refresh
    if (!shouldUseCache) {
      debugLogger.debug('Cache miss or force refresh, reloading skills');
      await this.refreshCache({
        reuseDiscovery: !options.force && !this.skillsCache,
      });
    } else {
      debugLogger.debug('Using cached skills');
    }

    const skills = this.collectCachedSkills(options.level);
    debugLogger.info(`Listed ${skills.length} unique skills`);
    return skills;
  }

  /**
   * Returns the currently committed cache without triggering discovery.
   *
   * Status and diagnostics callers must use this method instead of
   * `listSkills()` so a read-only request cannot turn a cold cache into a
   * filesystem scan. `null` means no refresh has committed yet.
   */
  getCachedSkills(level?: SkillLevel): SkillConfig[] | null {
    if (this.skillsCache === null) return null;
    return this.collectCachedSkills(level);
  }

  /** Whether missing entries in the current cache might be discovery failures. */
  hasDiscoveryErrors(): boolean {
    return this.discoveryHasErrors;
  }

  /** Whether discovery could not read every enabled source. */
  hasDiscoveryReadErrors(): boolean {
    return this.discoveryHasReadErrors;
  }

  private collectCachedSkills(level?: SkillLevel): SkillConfig[] {
    const skills: SkillConfig[] = [];
    const seenNames = new Set<string>();
    const levelsToCheck: SkillLevel[] = level
      ? [level]
      : ['project', 'user', 'extension', 'bundled'];

    // Collect skills from each level (precedence: project > user > extension > bundled)
    for (const level of levelsToCheck) {
      const levelSkills = this.skillsCache?.get(level) || [];
      debugLogger.debug(
        `Processing ${levelSkills.length} ${level} level skills`,
      );

      for (const skill of levelSkills) {
        if (
          level === 'bundled' &&
          skill.name === 'generated-ui' &&
          !this.config.isSkillEnabled(skill)
        )
          continue;
        // Skip if we've already seen this name (precedence: project > user > extension > bundled)
        if (seenNames.has(skill.name)) {
          debugLogger.debug(
            `Skipping duplicate skill: ${skill.name} (${level})`,
          );
          continue;
        }

        skills.push(skill);
        seenNames.add(skill.name);
      }
    }

    // Always return a stable alphabetical order. `priority:` only affects the
    // `/skills` listing, which applies its own priority sort at the display
    // layer (skillsCommand). Keeping listSkills() name-sorted means
    // programmatic consumers — notably SkillTool's model-facing
    // `<available_skills>` description — are not reordered by priority.
    skills.sort((a, b) => a.name.localeCompare(b.name));
    return skills;
  }

  /**
   * Loads a skill configuration by name.
   * If level is specified, only searches that level.
   * If level is omitted, searches in precedence order: project > user > extension > bundled.
   *
   * @param name - Name of the skill to load
   * @param level - Optional level to limit search to
   * @returns SkillConfig or null if not found
   * @throws {SkillError} If a matched skill's body cannot be loaded
   */
  async loadSkill(
    name: string,
    level?: SkillLevel,
  ): Promise<SkillConfig | null> {
    debugLogger.debug(
      `Loading skill: ${name}${level ? ` at level: ${level}` : ''}`,
    );

    if (level) {
      const skill = await this.findSkillByNameAtLevel(name, level);
      if (skill) {
        debugLogger.debug(`Found skill ${name} at ${level} level`);
      } else {
        debugLogger.debug(`Skill ${name} not found at ${level} level`);
      }
      return skill;
    }

    // Try project level first
    const projectSkill = await this.findSkillByNameAtLevel(name, 'project');
    if (projectSkill) {
      debugLogger.debug(`Found skill ${name} at project level`);
      return projectSkill;
    }

    // Try user level
    const userSkill = await this.findSkillByNameAtLevel(name, 'user');
    if (userSkill) {
      debugLogger.debug(`Found skill ${name} at user level`);
      return userSkill;
    }

    // Try extension level
    const extensionSkill = await this.findSkillByNameAtLevel(name, 'extension');
    if (extensionSkill) {
      debugLogger.debug(`Found skill ${name} at extension level`);
      return extensionSkill;
    }

    // Try bundled level (lowest precedence)
    const bundledSkill = await this.findSkillByNameAtLevel(name, 'bundled');
    if (bundledSkill) {
      debugLogger.debug(`Found skill ${name} at bundled level`);
    } else {
      debugLogger.debug(
        `Skill ${name} not found at any level (checked: project, user, extension, bundled)`,
      );
    }
    return bundledSkill;
  }

  /**
   * Loads a skill with its full content, ready for runtime use.
   * This includes loading additional files from the skill directory.
   *
   * @param name - Name of the skill to load
   * @param level - Optional level to limit search to
   * @returns SkillConfig or null if not found
   * @throws {SkillError} If a matched skill's body cannot be loaded
   */
  async loadSkillForRuntime(
    name: string,
    level?: SkillLevel,
  ): Promise<SkillConfig | null> {
    debugLogger.debug(
      `Loading skill for runtime: ${name}${level ? ` at level: ${level}` : ''}`,
    );
    const skill = await this.loadSkill(name, level);
    if (!skill) {
      debugLogger.debug(`Skill not found for runtime: ${name}`);
      return null;
    }

    debugLogger.info(
      `Skill loaded for runtime: ${name} from ${skill.filePath}`,
    );
    return skill;
  }

  /**
   * Validates a skill configuration.
   *
   * @param config - Configuration to validate
   * @returns Validation result
   */
  validateConfig(config: Partial<SkillConfig>): SkillValidationResult {
    return validateConfig(config);
  }

  /**
   * Refreshes the skills cache by loading all skills from disk.
   */
  async refreshCache(options?: {
    throwOnError?: boolean;
    reuseDiscovery?: boolean;
    preserveActivations?: boolean;
  }): Promise<void> {
    debugLogger.info('Refreshing skills cache...');
    const skillsCache = new Map<SkillLevel, SkillConfig[]>();
    this.parseErrors.clear();
    let discoveryHasErrors = false;
    let discoveryHasReadErrors = false;
    const onDiscoveryError = (error?: unknown, filePath?: string) => {
      discoveryHasErrors = true;
      if (filePath && error instanceof SkillError) {
        this.parseErrors.set(filePath, error);
      }
      if (
        !(
          error instanceof SkillError &&
          error.code === SkillErrorCode.PARSE_ERROR
        )
      ) {
        discoveryHasReadErrors = true;
      }
    };

    // Safe mode: only load bundled (system) skills
    const levels: SkillLevel[] = this.config.isSafeMode()
      ? ['bundled']
      : ['project', 'user', 'extension', 'bundled'];

    // Use allSettled so an unrecoverable error at one level (e.g. a hung
    // FS, a permission denial, an OS-level enoent on a removed config dir)
    // does not nuke the other three. Each level's own internal loop is
    // already error-isolated per skill — this guard catches errors that
    // bubble up to the level boundary.
    const settled = await Promise.allSettled(
      levels.map(async (level) => {
        const levelSkills = await this.listSkillsAtLevel(
          level,
          onDiscoveryError,
          options?.reuseDiscovery,
        );
        debugLogger.debug(`Loaded ${levelSkills.length} ${level} level skills`);
        return [level, levelSkills] as const;
      }),
    );

    let totalSkills = 0;
    const errors: unknown[] = [];
    for (let i = 0; i < settled.length; i++) {
      const result = settled[i];
      if (result.status === 'fulfilled') {
        const [level, levelSkills] = result.value;
        skillsCache.set(level, levelSkills);
        totalSkills += levelSkills.length;
      } else {
        errors.push(result.reason);
        onDiscoveryError();
        debugLogger.warn(
          `Failed to load ${levels[i]} level skills:`,
          result.reason,
        );
      }
    }

    // Publish completeness with the cache produced by this scan.
    this.discoveryHasErrors = discoveryHasErrors;
    this.discoveryHasReadErrors = discoveryHasReadErrors;
    this.skillsCache = skillsCache;

    // Rebuild the activation registry so that newly added/removed `paths:`
    // frontmatter takes effect. Prior activations do not carry across reloads.
    //
    // Two filters apply before a skill enters the registry:
    //
    // 1. Cross-level dedup with the same precedence as `listSkills()`
    //    (project > user > extension > bundled). Without this, a shadowed
    //    copy's `paths` glob can flip the visible (higher-precedence) skill
    //    of the same name to "active", even when the touched file does not
    //    match the visible skill's own globs.
    //
    // 2. Drop `disable-model-invocation` skills. They are hidden from the
    //    SkillTool listing entirely, so allowing path activation would only
    //    emit a misleading "<skill> is now available" reminder for a skill
    //    the model cannot then invoke.
    const seenForActivation = new Set<string>();
    const eligibleForActivation: SkillConfig[] = [];
    for (const level of levels) {
      for (const skill of skillsCache.get(level) ?? []) {
        if (seenForActivation.has(skill.name)) continue;
        seenForActivation.add(skill.name);
        if (skill.disableModelInvocation) continue;
        eligibleForActivation.push(skill);
      }
    }
    const { conditional } = splitConditionalSkills(eligibleForActivation);
    // Surface picomatch compile failures via parseErrors so a malformed
    // `paths:` glob shows up in `getParseErrors()` (and downstream
    // `/skills` UI) instead of only landing in debug logs. Otherwise
    // an author who wrote `src/***/file.tsx` sees a permanent "gated
    // by path-based activation" error with no actionable diagnostic.
    const previouslyActivated = options?.preserveActivations
      ? this.activationRegistry?.getActivatedNames()
      : undefined;
    this.activationRegistry = new SkillActivationRegistry(
      conditional,
      this.getProjectSkillsAnchorRoot(),
      (skill, pattern, error) => {
        this.parseErrors.set(
          `${skill.filePath}#paths[${pattern}]`,
          new SkillError(
            `Invalid glob in "paths": ${pattern} — ${error.message}`,
            SkillErrorCode.INVALID_CONFIG,
            skill.name,
          ),
        );
      },
      previouslyActivated,
    );

    debugLogger.info(
      `Skills cache refreshed: ${totalSkills} total skills loaded ` +
        `(${conditional.length} conditional)`,
    );
    try {
      await this.notifyChangeListeners(options);
    } catch (error) {
      errors.push(error);
    }
    if (options?.throwOnError && errors.length > 0) {
      throw new AggregateError(errors, 'Skill cache refresh failed.');
    }
  }

  /**
   * Whether the given skill is currently eligible to appear in the SkillTool
   * listing. Unconditional skills are always eligible; conditional skills
   * become eligible only after a tool invocation touches a file matching
   * their `paths:` globs. The bundled `/autofix-pr` skill is eligible only
   * while this session holds a watch.
   */
  isSkillActive(skill: SkillConfig, callerConfig?: Config): boolean {
    if (isBundledAutofixPr(skill)) {
      return this.hasAutofixPrWatch();
    }
    if (isBundledAutofixCi(skill)) {
      return (
        (callerConfig ?? this.config).isAutofixCiSessionActive?.() === true
      );
    }
    if (!skill.paths || skill.paths.length === 0) return true;
    return this.activationRegistry?.isActivated(skill.name) ?? false;
  }

  /**
   * Whether this session holds an `/autofix-pr` watch: one its own `prepare`
   * confirmed from this directory, or a scheduled task whose probe names this
   * session AND matches a record the helper wrote. The task outlives a
   * restart, so a rehydrated round still finds the skill; the confirmed watch
   * covers a start before its task exists, and one rooted outside this
   * session's directory (a terminal session in a linked worktree watches from
   * the clone's main worktree).
   *
   * The probe's shape is not authorization on its own: `cron_create` takes the
   * gate from the model, so a watch-free session could otherwise hand-write a
   * probe naming itself and have the skill — with its `allowedTools` — offered
   * without asking. The task id must therefore come from `schedule`'s own
   * record, or from the state file `prepare`/`schedule` leave behind, which is
   * what survives a restart. That file is the weaker of the two — the
   * workspace can write it — so it re-offers the skill across a restart and
   * grants nothing else.
   */
  private hasAutofixPrWatch(): boolean {
    const sessionId = this.config.getSessionId();
    const targetDir = this.config.getTargetDir();
    if (hasConfirmedWatch(sessionId, targetDir)) return true;
    if (!this.config.isCronEnabled()) return false;
    return this.config
      .getCronScheduler()
      .list()
      .some((job) => {
        const probe = autofixPrWatchGate(job.gate);
        if (!probe || probe.session !== sessionId) return false;
        return (
          hasRecordedWatchTask(sessionId, probe.pr, probe.task) ||
          watchStateConfirmsTask(targetDir, probe.pr, sessionId, probe.task)
        );
      });
  }

  /**
   * Activate any conditional skills whose `paths:` globs match `filePath`.
   * Returns the names of skills newly activated by this call. When at least
   * one skill activates, change listeners are notified and awaited — so by
   * the time this method resolves, downstream consumers (notably
   * `SkillTool.refreshSkills` updating validation state) have applied the
   * new state. Callers can therefore announce the activation in the same
   * turn without racing against stale validation data.
   *
   * The activation registry reference is captured at call entry; if a
   * concurrent `refreshCache` rebuilds the registry mid-call, this
   * invocation finishes against the registry it started with, so a
   * returned name is consistent with the listener state that's about to
   * be observed.
   */
  async matchAndActivateByPath(filePath: string): Promise<string[]> {
    return this.matchAndActivateByPaths([filePath]);
  }

  /**
   * Batch variant of {@link matchAndActivateByPath}: activate skills for
   * an array of file paths and fire change listeners exactly once across
   * all of them. Used by `coreToolScheduler` so a single tool call that
   * names N paths (e.g. ripGrep with multiple `paths:` entries) does not
   * trigger N successive `SkillTool.refreshSkills` listener round-trips.
   */
  async matchAndActivateByPaths(
    filePaths: readonly string[],
  ): Promise<string[]> {
    const registry = this.activationRegistry;
    if (!registry || filePaths.length === 0) return [];
    // Tools resolve a relative argument against the session directory, while
    // the registry anchors `paths:` globs at the project-skills root — which a
    // subdirectory session binds somewhere else. Resolve here so the relative
    // and absolute spellings of one file activate the same skills.
    const sessionRoot = this.config.getProjectRoot();
    const newlyAcrossPaths = new Set<string>();
    for (const filePath of filePaths) {
      const touchedPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(sessionRoot, filePath);
      for (const name of await registry.matchAndConsume(touchedPath)) {
        newlyAcrossPaths.add(name);
      }
    }
    if (newlyAcrossPaths.size > 0) {
      await this.notifyChangeListeners();
    }
    return Array.from(newlyAcrossPaths);
  }

  /** Names of all conditional skills activated so far (read-only snapshot). */
  getActivatedSkillNames(): ReadonlySet<string> {
    return this.activationRegistry?.getActivatedNames() ?? new Set();
  }

  /**
   * Starts watching skill directories for changes.
   */
  async startWatching(): Promise<void> {
    if (this.watchStarted) {
      debugLogger.debug('Skill watching already started, skipping');
      return;
    }

    if (this.config.getBareMode()) {
      debugLogger.info(
        'Bare mode enabled; refreshing skill cache without starting watchers',
      );
      await this.refreshCache();
      return;
    }

    debugLogger.info('Starting skill directory watchers...');
    this.watchStarted = true;
    const generation = ++this.watchGeneration;
    await this.ensureUserSkillsDir();
    await this.refreshCache({ reuseDiscovery: !this.skillsCache });
    if (!this.watchStarted || this.watchGeneration !== generation) {
      return;
    }
    this.updateWatchersFromCache();
    debugLogger.info('Skill directory watchers started');
  }

  /**
   * Arms directory watchers using the already-populated skills cache, then
   * runs a single stat-reused reconciliation once watchers are ready so
   * additions, edits, or deletions during the deferred window are not lost.
   */
  async armWatchersIfCached(): Promise<void> {
    if (
      this.watchStarted ||
      !this.skillsCache ||
      this.config.getBareMode() ||
      this.config.isSafeMode() ||
      this.config.getShellExecutionSandbox?.()
    ) {
      return;
    }
    this.watchStarted = true;
    const generation = ++this.watchGeneration;
    await this.ensureUserSkillsDir();
    if (!this.watchStarted || this.watchGeneration !== generation) {
      return;
    }
    this.updateWatchersFromCache();
    const watcherReadies = [...this.watchers.values()]
      .map((lease) => lease.ready)
      .filter((p): p is Promise<void> => p !== undefined);
    if (watcherReadies.length > 0) {
      await Promise.all(watcherReadies);
    }
    if (!this.watchStarted || this.watchGeneration !== generation) {
      return;
    }
    await this.refreshCache({
      reuseDiscovery: true,
      preserveActivations: true,
    });
    if (!this.watchStarted || this.watchGeneration !== generation) {
      return;
    }
    this.updateWatchersFromCache();
  }

  /**
   * Stops watching skill directories for changes.
   */
  stopWatching(): void {
    debugLogger.info('Stopping skill directory watchers...');
    this.watchStarted = false;
    this.watchGeneration += 1;
    for (const lease of this.watchers.values()) {
      lease.release();
    }
    this.watchers.clear();
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    debugLogger.info('Skill directory watchers stopped');
  }

  /**
   * Parses a SKILL.md file and returns the configuration.
   *
   * @param filePath - Path to the SKILL.md file
   * @param level - Storage level
   * @returns SkillConfig
   * @throws SkillError if parsing fails
   */
  parseSkillFile(filePath: string, level: SkillLevel): Promise<SkillConfig> {
    return this.parseSkillFileInternal(filePath, level);
  }

  /**
   * Internal implementation of skill file parsing.
   */
  private async parseSkillFileInternal(
    filePath: string,
    level: SkillLevel,
  ): Promise<SkillConfig> {
    let content: string;

    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      debugLogger.error(
        `Failed to read skill file ${filePath}: ${errorMessage}`,
      );
      const skillError = new SkillError(
        `Failed to read skill file: ${errorMessage}`,
        SkillErrorCode.FILE_ERROR,
      );
      this.parseErrors.set(filePath, skillError);
      throw skillError;
    }

    return this.parseSkillContent(content, filePath, level);
  }

  /**
   * Parses skill content from a string.
   *
   * @param content - File content
   * @param filePath - File path for error reporting
   * @param level - Storage level
   * @returns SkillConfig
   * @throws SkillError if parsing fails
   */
  parseSkillContent(
    content: string,
    filePath: string,
    level: SkillLevel,
  ): SkillConfig {
    try {
      const normalizedContent = normalizeContent(content);

      // Split frontmatter and content
      const frontmatterRegex = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/;
      const match = normalizedContent.match(frontmatterRegex);

      if (!match) {
        throw new Error('Invalid format: missing YAML frontmatter');
      }

      const [, frontmatterYaml, body] = match;

      // Parse YAML frontmatter
      const frontmatter = parseYaml(frontmatterYaml) as Record<string, unknown>;

      // Extract required fields
      const nameRaw = frontmatter['name'];
      const descriptionRaw = frontmatter['description'];

      if (nameRaw == null || nameRaw === '') {
        throw new Error('Missing "name" in frontmatter');
      }

      if (descriptionRaw == null || descriptionRaw === '') {
        throw new Error('Missing "description" in frontmatter');
      }

      // Convert to strings
      const name = String(nameRaw);
      // Reject unsafe names early — the value flows into the SkillTool
      // description, schema enums, and the path-activation
      // <system-reminder>, all of which the model treats as trusted text.
      validateSkillName(name);
      const description = String(descriptionRaw);

      // Extract optional fields
      const allowedTools = parseAllowedToolsField(frontmatter);

      // Extract hooks configuration
      let hooks: SkillHooksSettings | undefined;
      const hooksRaw = frontmatter['hooks'];
      if (
        hooksRaw !== undefined &&
        typeof hooksRaw === 'object' &&
        hooksRaw !== null &&
        !Array.isArray(hooksRaw)
      ) {
        hooks = this.parseHooksConfig(hooksRaw as Record<string, unknown>);
      }

      // Set skillRoot to the directory containing SKILL.md
      const skillRoot = path.dirname(filePath);
      // Extract optional model field
      const model = parseModelField(frontmatter);

      // Extract argument-hint, when_to_use, disable-model-invocation, and
      // user-invocable
      const argumentHint =
        typeof frontmatter['argument-hint'] === 'string'
          ? frontmatter['argument-hint']
          : undefined;
      const whenToUse =
        typeof frontmatter['when_to_use'] === 'string'
          ? frontmatter['when_to_use']
          : undefined;
      const disableModelInvocationRaw = frontmatter['disable-model-invocation'];
      const disableModelInvocation =
        disableModelInvocationRaw === true ||
        disableModelInvocationRaw === 'true'
          ? true
          : undefined;
      const userInvocable = parseUserInvocableField(frontmatter);

      // Optional `mcp` frontmatter: MCP server names this skill depends on
      // (#17317). Same shape as skill-load.ts's parser — accept a string or
      // a list; anything else is ignored so malformed entries never break
      // skill loading. Both SKILL.md parsers must agree on the field.
      const mcpServers = parseMcpServersField(frontmatter);

      // Optional `paths` frontmatter: glob patterns that gate when this skill
      // is offered to the model (conditional skill).
      const paths = parsePathsField(frontmatter);

      // Optional `priority` frontmatter: higher values sort first.
      // Pass our own logger so the warning is tagged [SKILL_MANAGER]
      // rather than [SKILL_LOAD] — matches the namespace of the rest of
      // the project/user/bundled parse path.
      const priority = parsePriorityField(frontmatter, filePath, (msg) =>
        debugLogger.warn(msg),
      );

      const config: SkillConfig = {
        name,
        description,
        allowedTools,
        mcpServers,
        hooks,
        skillRoot,
        argumentHint,
        model,
        level,
        filePath,
        body: body.trim(),
        whenToUse,
        disableModelInvocation,
        userInvocable,
        paths,
        priority,
      };

      // Validate the parsed configuration
      const validation = this.validateConfig(config);
      if (!validation.isValid) {
        throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
      }

      debugLogger.debug(
        `Successfully parsed skill: ${name} (${level}) from ${filePath}`,
      );
      return config;
    } catch (error) {
      const skillError = new SkillError(
        `Failed to parse skill file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        SkillErrorCode.PARSE_ERROR,
      );
      this.parseErrors.set(filePath, skillError);
      throw skillError;
    }
  }

  /**
   * Parses hooks configuration from frontmatter.
   *
   * @param hooksRaw - Raw hooks object from frontmatter
   * @returns Parsed SkillHooksSettings
   */
  private parseHooksConfig(
    hooksRaw: Record<string, unknown>,
  ): SkillHooksSettings {
    const hooks: SkillHooksSettings = {};

    // Get valid hook event names
    const validEvents = Object.values(HookEventName);

    for (const [eventName, matchersRaw] of Object.entries(hooksRaw)) {
      // Validate event name
      if (!validEvents.includes(eventName as HookEventName)) {
        debugLogger.warn(`Unknown hook event: ${eventName}, skipping`);
        continue;
      }

      // Parse matchers array
      if (!Array.isArray(matchersRaw)) {
        debugLogger.warn(`Hooks for ${eventName} must be an array, skipping`);
        continue;
      }

      const matchers: HookDefinition[] = [];
      for (const matcherRaw of matchersRaw) {
        if (typeof matcherRaw !== 'object' || matcherRaw === null) {
          debugLogger.warn(`Invalid matcher in ${eventName}, skipping`);
          continue;
        }

        const matcher = matcherRaw as Record<string, unknown>;
        const hookDef = this.parseHookMatcher(matcher);
        if (hookDef) {
          matchers.push(hookDef);
        }
      }

      if (matchers.length > 0) {
        hooks[eventName as HookEventName] = matchers;
      }
    }

    return hooks;
  }

  /**
   * Parses a single hook matcher configuration.
   *
   * @param matcher - Raw matcher object
   * @returns HookDefinition or null if invalid
   */
  private parseHookMatcher(
    matcher: Record<string, unknown>,
  ): HookDefinition | null {
    const matcherPattern = matcher['matcher'] as string | undefined;
    const hooksRaw = matcher['hooks'] as unknown[] | undefined;

    if (!hooksRaw || !Array.isArray(hooksRaw)) {
      debugLogger.warn('Matcher missing hooks array, skipping');
      return null;
    }

    const hooks: Array<CommandHookConfig | HttpHookConfig> = [];

    for (const hookRaw of hooksRaw) {
      if (typeof hookRaw !== 'object' || hookRaw === null) {
        continue;
      }

      const hook = hookRaw as Record<string, unknown>;
      const hookType = hook['type'] as string;

      if (hookType === 'command') {
        if (hasInvalidCommandHookArgs(hook)) {
          debugLogger.warn(
            'Command hook "args" must be a list of strings, skipping',
          );
          continue;
        }
        const command = hook['command'];
        if (hook['args'] !== undefined && !isNonBlankHookCommand(command)) {
          debugLogger.warn(
            'Exec-form hook requires a non-empty string "command", skipping',
          );
          continue;
        }
        const commandHook: CommandHookConfig = {
          type: HookType.Command,
          command: command as string,
          ...(hook['args'] !== undefined && { args: hook['args'] as string[] }),
          timeout: hook['timeout'] as number | undefined,
          statusMessage: hook['statusMessage'] as string | undefined,
          enabled:
            typeof hook['enabled'] === 'boolean' ? hook['enabled'] : undefined,
          shell: hook['shell'] as 'bash' | 'powershell' | undefined,
          // Skill hooks don't copy the async flag into the runtime config.
          onFailure:
            hook['async'] === true && hook['onFailure'] === 'block'
              ? undefined
              : (hook['onFailure'] as HookOnFailure | undefined),
          if: hook['if'] as string | undefined,
          ...(hook['once'] === true && { once: true }),
        };
        hooks.push(commandHook);
      } else if (hookType === 'http') {
        const httpHook: HttpHookConfig = {
          type: HookType.Http,
          url: hook['url'] as string,
          headers: hook['headers'] as Record<string, string> | undefined,
          allowedEnvVars: hook['allowedEnvVars'] as string[] | undefined,
          timeout: hook['timeout'] as number | undefined,
          statusMessage: hook['statusMessage'] as string | undefined,
          enabled:
            typeof hook['enabled'] === 'boolean' ? hook['enabled'] : undefined,
          onFailure: hook['onFailure'] as HookOnFailure | undefined,
          if: hook['if'] as string | undefined,
          ...(hook['once'] === true && { once: true }),
        };
        hooks.push(httpHook);
      } else {
        debugLogger.warn(`Unknown hook type: ${hookType}, skipping`);
      }
    }

    if (hooks.length === 0) {
      return null;
    }

    return {
      matcher: matcherPattern,
      hooks,
    };
  }

  /**
   * Root that project-level skills are anchored to: the bound workspace
   * storage root, except inside a worktree-isolated session, where skills stay
   * working-tree state so the checkout's own `.qwen/skills` is discovered and
   * `paths:` globs keep resolving against the files that session edits.
   */
  getProjectSkillsAnchorRoot(): string {
    return resolveProjectSkillsAnchorRoot(this.config);
  }

  /**
   * Gets the base directory for skills at a specific level.
   *
   * @param level - Storage level
   * @returns Absolute directory paths
   */
  getSkillsBaseDirs(level: SkillLevel): string[] {
    switch (level) {
      case 'project':
        return SKILL_PROVIDER_CONFIG_DIRS.map((v) =>
          path.join(this.getProjectSkillsAnchorRoot(), v, SKILLS_CONFIG_DIR),
        );
      case 'user': {
        // Resolve the defaults so they compare byte-equal to the path.resolve'd
        // custom dirs in the dedup below. `project` has no such comparison and
        // joins onto an already-absolute root, so it deliberately does not.
        const dirs = SKILL_PROVIDER_CONFIG_DIRS.map((v) =>
          path.resolve(
            v === QWEN_DIR
              ? path.join(Storage.getGlobalQwenDir(), SKILLS_CONFIG_DIR)
              : path.join(os.homedir(), v, SKILLS_CONFIG_DIR),
          ),
        );
        for (const customDir of this.config.getCustomSkillDirs?.() ?? []) {
          const homeExpanded = expandHomeDir(customDir);
          const expanded = path.resolve(homeExpanded);
          if (!path.isAbsolute(homeExpanded)) {
            debugLogger.warn(
              `Custom skill directory "${customDir}" is relative; ` +
                `resolved to "${expanded}" against the working directory`,
            );
          }
          if (!dirs.includes(expanded)) {
            dirs.push(expanded);
          }
        }
        return dirs;
      }
      case 'bundled':
        return [this.bundledSkillsDir];
      case 'extension':
        throw new Error(
          'Extension skills do not have a base directory; they are loaded from active extensions.',
        );
      default:
        throw new Error(`Unknown skill level: ${level as string}`);
    }
  }

  /**
   * Lists skills at a specific level.
   *
   * @param level - Storage level to scan
   * @returns Array of skill configurations
   */
  private async listSkillsAtLevel(
    level: SkillLevel,
    onDiscoveryError?: (error?: unknown, filePath?: string) => void,
    reuseDiscovery = false,
  ): Promise<SkillConfig[]> {
    if (this.config.getBareMode()) {
      debugLogger.debug(`Skipping ${level} level skills in bare mode`);
      return [];
    }

    if (this.config.getDisabledSkillLevels?.().has(level)) {
      debugLogger.debug(`Skipping disabled ${level} skill level`);
      return [];
    }

    const projectRoot = this.getProjectSkillsAnchorRoot();
    const homeDir = os.homedir();
    const isHomeDirectory = path.resolve(projectRoot) === path.resolve(homeDir);

    // If project level is requested but project root is same as home directory,
    // return empty array to avoid conflicts between project and global skills
    if (level === 'project' && isHomeDirectory) {
      debugLogger.debug(
        'Skipping project-level skills: project root is home directory',
      );
      return [];
    }

    if (level === 'extension') {
      const extensions = this.config.getActiveExtensions();
      const skills: SkillConfig[] = [];
      for (const extension of extensions) {
        if (extension.skillsDiscoveryHasErrors) onDiscoveryError?.();
        extension.skills?.forEach((skill) => {
          // Extension skills bypass parseSkillContent / validateConfig, so a
          // non-number `priority` would silently sort at the bottom of the
          // `/skills` listing with no diagnostic. Warn here so the extension
          // author sees the same signal a SKILL.md author would.
          const hasInvalidPriority =
            skill.priority !== undefined &&
            (typeof skill.priority !== 'number' ||
              !Number.isFinite(skill.priority));
          if (hasInvalidPriority) {
            debugLogger.warn(
              `Extension "${extension.name}" skill "${skill.name}" has invalid priority (${typeof skill.priority}: ${String(skill.priority)}); treating as 0.`,
            );
          }
          const cloned = cloneSkillConfig(skill);
          // The registry identity carries the owner, so two extensions
          // shipping `pdf` contribute two names and a reader can tell where
          // a skill came from. The manifest and the workspace
          // extension-skill store keep using the authored spelling;
          // `Config.isSkillEnabled` bridges the two.
          cloned.name = qualifySkillName(extension.name, skill.name);
          cloned.authoredName = skill.name;
          cloned.extensionName = extension.name;
          cloned.extensionDisplayName = extension.displayName;
          // Normalize so downstream consumers reading `skill.priority`
          // (e.g. the `/skills` display sort) observe the same value
          // reflected by the warning above.
          cloned.priority = hasInvalidPriority
            ? 0
            : (skill.priority as number | undefined);
          skills.push(cloned);
        });
      }
      debugLogger.debug(
        `Loaded ${skills.length} extension-level skills from ${extensions.length} extensions`,
      );
      return skills;
    }

    const load = (dir: string) => {
      if (
        !onDiscoveryError ||
        !sessionIdContext.getStore() ||
        !path.isAbsolute(dir)
      ) {
        return this.loadSkillsFromDir(dir, level, onDiscoveryError);
      }
      const key =
        level === 'project'
          ? JSON.stringify([
              this.config.getWorkingDir(),
              projectRoot,
              this.config.getSessionRuntimeBaseDir(),
              this.config.getCustomSkillDirs(),
              [...this.config.getDisabledSkillLevels()],
              this.config.isSafeMode(),
              level,
              dir,
            ])
          : JSON.stringify([
              this.config.getSessionRuntimeBaseDir(),
              ...(level === 'user' ? [this.config.getCustomSkillDirs()] : []),
              [...this.config.getDisabledSkillLevels()],
              this.config.isSafeMode(),
              level,
              dir,
            ]);
      return discoverWorkspaceSkills(
        key,
        dir,
        reuseDiscovery,
        (observe, report) =>
          this.loadSkillsFromDir(dir, level, report, observe),
        onDiscoveryError,
      );
    };
    if (level === 'bundled') {
      const bundledDir = this.bundledSkillsDir;
      debugLogger.debug(`Loading bundled skills from: ${bundledDir}`);
      const skills = await load(bundledDir);
      const generatedUiDir = this.config.getBundledGeneratedUiSkillsDir?.();
      if (generatedUiDir) {
        skills.push(...(await load(generatedUiDir)));
      }
      const onBodyError = (filePath: string, error: SkillError) => {
        this.parseErrors.set(filePath, error);
      };
      const onBodySuccess = (filePath: string) => {
        this.parseErrors.delete(filePath);
      };
      for (const skill of skills) {
        bindSkillBodyErrorHandler(skill, onBodyError, onBodySuccess);
      }
      debugLogger.debug(`Loaded ${skills.length} bundled skills`);
      return skills;
    }

    // Iterate provider directories in PROVIDER_CONFIG_DIRS order.
    // The first directory that contains a skill with a given name wins,
    // so the order defines implicit precedence (.qwen > .agent > .cursor > ...).
    // Load in parallel but fold sequentially to preserve precedence.
    const baseDirs = this.getSkillsBaseDirs(level);
    const perDirSkills = await Promise.all(
      baseDirs.map((baseDir) => {
        debugLogger.debug(`Loading ${level} level skills from: ${baseDir}`);
        return load(baseDir);
      }),
    );
    const skills: SkillConfig[] = [];
    const seenNames = new Set<string>();
    for (let i = 0; i < baseDirs.length; i++) {
      const baseDir = baseDirs[i];
      for (const skill of perDirSkills[i]) {
        if (seenNames.has(skill.name)) {
          debugLogger.debug(
            `Skipping duplicate skill at ${level} level: ${skill.name} from ${baseDir}`,
          );
          continue;
        }
        seenNames.add(skill.name);
        skills.push(skill);
      }
    }
    debugLogger.debug(`Loaded ${skills.length} ${level} level skills`);
    return skills;
  }

  async loadSkillsFromDir(
    baseDir: string,
    level: SkillLevel,
    onDiscoveryError?: (error?: unknown, filePath?: string) => void,
    observe?: (file: string) => Promise<void>,
  ): Promise<SkillConfig[]> {
    debugLogger.debug(`Loading skills from directory: ${baseDir}`);
    if (level === 'bundled') {
      const manifestSkills = await this.tryLoadBundledSkillsFromManifest(
        baseDir,
        onDiscoveryError,
        observe,
      );
      if (manifestSkills !== null) {
        return manifestSkills;
      }
    }
    try {
      const entries = await fs.readdir(baseDir, { withFileTypes: true });
      debugLogger.debug(`Found ${entries.length} entries in ${baseDir}`);

      // The returned `loaded` array preserves entries order via Promise.all,
      // but `parseSkillFileInternal` writes into `this.parseErrors` as each
      // promise settles, so the Map's insertion order reflects parse-finish
      // order, not on-disk order. Today the only consumer iterates without
      // any ordering assumption (`tools/skill.ts`); preserve that contract.
      const loaded = await Promise.all(
        entries.map(async (entry) => {
          // Skip transient install artifacts (backup / staging dirs left
          // behind by a crashed reinstall). Without this filter a stale
          // `.backup-*` sibling with a valid SKILL.md would be loaded as a
          // duplicate skill, and a "deleted" skill could reappear from its
          // backup sibling.
          // Match only the actual artifact shape
          // (`.backup-<pid>-<timestamp>` / `.installing-<pid>-<timestamp>`,
          // anchored at the end of the entry name) so that legitimate skill
          // dirs whose names merely contain `.backup-` or `.installing-`
          // (e.g. `db.backup-2024`) are not skipped.
          if (
            /\.backup-\d+-\d+$/.test(entry.name) ||
            /\.installing-\d+-\d+$/.test(entry.name)
          ) {
            debugLogger.debug(`Skipping install artifact entry: ${entry.name}`);
            return null;
          }

          const isDirectory = entry.isDirectory();
          const isSymlink = entry.isSymbolicLink();

          if (!isDirectory && !isSymlink) {
            debugLogger.warn(`Skipping non-directory entry: ${entry.name}`);
            return null;
          }

          const skillDir = path.join(baseDir, entry.name);

          // For symlinks, verify the target (a) resolves and (b) is a
          // directory. Shared with `skill-load.ts` so the two parsers
          // stay in sync. Targets pointing outside `baseDir` are
          // allowed — see `symlinkScope.ts` for the rationale.
          if (isSymlink) {
            const check = await validateSymlinkTarget(skillDir);
            if (!check.ok) {
              if (
                check.reason === 'invalid' &&
                !(isNodeError(check.error) && check.error.code === 'ENOENT')
              ) {
                onDiscoveryError?.();
              }
              if (check.reason === 'not-directory') {
                debugLogger.warn(
                  `Skipping symlink ${entry.name} that does not point to a directory`,
                );
              } else {
                debugLogger.warn(
                  `Skipping invalid symlink ${entry.name}: ${check.error instanceof Error ? check.error.message : 'Unknown error'}`,
                );
              }
              // Fingerprint the link, not `<link>/SKILL.md`: the latter is
              // ENOTDIR for a link to a file, which would suppress publication
              // for the whole directory forever. The link's own stamp still
              // moves when it is retargeted at a real skill directory.
              await observe?.(skillDir);
              return null;
            }
          }

          const skillManifest = path.join(skillDir, SKILL_MANIFEST_FILE);
          await observe?.(skillManifest);

          try {
            await fs.access(skillManifest);
            return await this.parseSkillFileInternal(skillManifest, level);
          } catch (error) {
            if (!(isNodeError(error) && error.code === 'ENOENT')) {
              onDiscoveryError?.(error, skillManifest);
            }
            if (error instanceof SkillError) {
              debugLogger.error(
                `Failed to parse skill at ${skillDir}: ${error.message}`,
              );
            } else {
              debugLogger.debug(
                `No valid SKILL.md found in ${skillDir}, skipping`,
              );
            }
            return null;
          }
        }),
      );

      return loaded.filter((s): s is SkillConfig => s !== null);
    } catch (error) {
      if (!(isNodeError(error) && error.code === 'ENOENT')) {
        onDiscoveryError?.();
      } else if (level === 'bundled') {
        debugLogger.warn(
          `Bundled skills directory not found: ${baseDir}. This may indicate an incomplete installation.`,
        );
      }
      // Directory doesn't exist or can't be read
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      debugLogger.debug(
        `Cannot read skills directory ${baseDir}: ${errorMessage}`,
      );
      return [];
    }
  }

  private async tryLoadBundledSkillsFromManifest(
    baseDir: string,
    onDiscoveryError?: (error?: unknown, filePath?: string) => void,
    observe?: (file: string) => Promise<void>,
  ): Promise<SkillConfig[] | null> {
    const manifestPath = path.join(baseDir, BUNDLED_SKILLS_MANIFEST_FILENAME);
    await observe?.(manifestPath);
    let raw: string;
    try {
      raw = await fs.readFile(manifestPath, 'utf8');
    } catch {
      return null;
    }

    const manifest = parseBundledSkillsManifest(raw);
    if (!manifest) {
      debugLogger.warn(
        `Invalid or incompatible bundled skills manifest at ${manifestPath}; falling back to directory scan`,
      );
      return null;
    }

    for (const err of manifest.parseErrors) {
      const absFilePath = path.join(
        baseDir,
        ...err.relativeFilePath.split('/'),
      );
      const skillError = new SkillError(err.message, err.code);
      this.parseErrors.set(absFilePath, skillError);
      onDiscoveryError?.(skillError, absFilePath);
    }

    const onBodyError = (filePath: string, error: SkillError) => {
      this.parseErrors.set(filePath, error);
    };
    const onBodySuccess = (filePath: string) => {
      this.parseErrors.delete(filePath);
    };
    const probes = await Promise.all(
      manifest.skills.map(async (entry) => {
        const skillManifest = path.join(
          baseDir,
          ...entry.relativeFilePath.split('/'),
        );
        await observe?.(skillManifest);
        try {
          await fs.access(skillManifest, fsSync.constants.R_OK);
          return { entry, skillManifest, outcome: 'ready' as const };
        } catch (error) {
          if (isNodeError(error) && error.code === 'ENOENT') {
            return { entry, skillManifest, outcome: 'missing' as const };
          }
          return {
            entry,
            skillManifest,
            outcome: 'error' as const,
            skillError: new SkillError(
              `Failed to read skill file: ${error instanceof Error ? error.message : 'Unknown error'}`,
              SkillErrorCode.FILE_ERROR,
            ),
          };
        }
      }),
    );
    const skills: SkillConfig[] = [];
    for (const probe of probes) {
      const { entry, skillManifest } = probe;
      if (entry.warnings?.length) {
        debugLogger.warn(
          `Bundled skill "${entry.name}" warnings: ${entry.warnings.join(', ')}`,
        );
      }
      if (probe.outcome === 'missing') {
        debugLogger.debug(
          `Bundled skill file not found for "${entry.name}": ${skillManifest}`,
        );
        continue;
      }
      if (probe.outcome === 'error') {
        this.parseErrors.set(skillManifest, probe.skillError);
        onDiscoveryError?.(probe.skillError, skillManifest);
        debugLogger.error(
          `Failed to access bundled skill at ${skillManifest}: ${probe.skillError.message}`,
        );
        continue;
      }
      skills.push(
        materializeBundledSkillFromManifest(
          entry,
          baseDir,
          onBodyError,
          onBodySuccess,
        ),
      );
    }
    debugLogger.debug(
      `Loaded ${skills.length} bundled skills from manifest: ${manifestPath}`,
    );
    return skills;
  }

  /**
   * Finds a skill by name at a specific level.
   *
   * @param name - Name of the skill to find
   * @param level - Storage level to search
   * @returns SkillConfig or null if not found
   * @throws {SkillError} If the matched skill's body cannot be loaded
   */
  private async findSkillByNameAtLevel(
    name: string,
    level: SkillLevel,
  ): Promise<SkillConfig | null> {
    await this.ensureLevelCache(level);

    const levelSkills = this.skillsCache?.get(level) || [];

    // Find the skill with matching name
    const skill =
      levelSkills.find(
        (candidate) =>
          candidate.name === name &&
          (level !== 'bundled' ||
            name !== 'generated-ui' ||
            this.config.isSkillEnabled(candidate)),
      ) || null;

    if (!skill) {
      return null;
    }

    try {
      const loaded = await ensureSkillBodyLoaded(skill);
      this.parseErrors.delete(skill.filePath);
      return loaded;
    } catch (error) {
      const skillError =
        error instanceof SkillError
          ? error
          : new SkillError(
              `Failed to load skill file: ${error instanceof Error ? error.message : 'Unknown error'}`,
              SkillErrorCode.FILE_ERROR,
            );
      this.parseErrors.set(skill.filePath, skillError);
      debugLogger.error(
        `Failed to load body for skill ${skill.name} at ${skill.filePath}: ${skillError.message}`,
      );
      throw skillError;
    }
  }

  /**
   * Ensures the cache is populated for a specific level without loading other levels.
   */
  private async ensureLevelCache(level: SkillLevel): Promise<void> {
    if (!this.skillsCache) {
      this.skillsCache = new Map<SkillLevel, SkillConfig[]>();
    }

    if (!this.skillsCache.has(level)) {
      const levelSkills = await this.listSkillsAtLevel(level);
      this.skillsCache.set(level, levelSkills);
    }
  }

  // Only watch project and user skill directories for changes.
  // Bundled skills are immutable (shipped with the package) and extension
  // skills are managed by the extension system, so neither needs watching.
  private updateWatchersFromCache(): void {
    if (this.config.getBareMode()) {
      return;
    }

    const watchTargets = new Set<string>(
      (['project', 'user'] as const)
        .map((level) => this.getSkillsBaseDirs(level))
        .reduce((acc, baseDirs) => acc.concat(baseDirs), [])
        .filter((baseDir) => fsSync.existsSync(baseDir)),
    );

    for (const existingPath of this.watchers.keys()) {
      if (!watchTargets.has(existingPath)) {
        this.watchers.get(existingPath)?.release();
        this.watchers.delete(existingPath);
      }
    }

    for (const watchPath of watchTargets) {
      if (this.watchers.has(watchPath)) {
        continue;
      }

      const lease = this.acquireWatcher(
        watchPath,
        () => {
          this.scheduleRefresh();
        },
        (targetPath) =>
          watchFs(targetPath, {
            ignoreInitial: true,
            ignored: watcherIgnored,
            depth: WATCHER_MAX_DEPTH,
          }),
      );
      if (lease) {
        this.watchers.set(watchPath, lease);
      }
    }
  }

  private scheduleRefresh(): void {
    if (!this.watchStarted) {
      return;
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (!this.watchStarted) {
        return;
      }
      const generation = this.watchGeneration;
      // Stat-validated reuse keeps unchanged provider/bundled dirs from being
      // re-parsed across every live session watching the same root.
      void this.refreshCache({ reuseDiscovery: true }).then(() => {
        if (this.watchStarted && this.watchGeneration === generation) {
          this.updateWatchersFromCache();
        }
      });
    }, 150);
  }

  private async ensureUserSkillsDir(): Promise<void> {
    const baseDir = path.join(Storage.getGlobalQwenDir(), SKILLS_CONFIG_DIR);
    if (fsSync.existsSync(baseDir)) {
      return;
    }
    try {
      await fs.mkdir(baseDir, { recursive: true });
    } catch (error) {
      debugLogger.warn(
        `Failed to create user skills directory at ${baseDir}:`,
        error,
      );
    }
  }
}
