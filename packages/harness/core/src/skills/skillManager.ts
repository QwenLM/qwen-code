/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import {
  drainSkillLoadErrors,
  normalizePluginMarketplaceMetadata,
  type PluginMarketplaceMetadata,
  loadSkillFromFile,
  loadSkillsFromDir,
  type SkillDefinition,
  type SkillSource,
} from '@qwen-code/resource';
import { closeDirHandleQuietly } from '../utils/dirHandle.js';
import type { Config } from '../config/config.js';
import { resolveWorkflowsEnabled } from '../config/feature-flags.js';
import {
  isManagedResourceLocked,
  type ManagedSkillResource,
} from '../config/managedResources.js';
import { createWorkflowRegistryFromConfig } from '../workflows/workflow-registry.js';
import { workflowToSkill } from '../workflows/workflow-skills.js';
import { SkillUsage } from './skillUsage.js';
import type { LoadedPlugin } from '../plugins/types.js';
import { getLoadedPluginId } from '../plugins/management/pluginDependencies.js';
import { readPluginMarketplaceMetadata } from '../plugins/pluginMarketplaceMetadata.js';
import { loadAllPluginCommandsAsForkSkills } from '../plugins/loadPluginCommands.js';
import type { AgentSource } from '../agents/types.js';
import { runLogger } from '../utils/runLogger.js';
import { coreEvents } from '../utils/events.js';
import {
  listEmbeddedAssetsUnder,
  resolveRuntimeAssetPath,
} from '../utils/runtimeAssetPath.js';
import {
  initBundledSkills,
  type BundledSkillRegistration,
  type BundledSkillRegistrar,
} from './bundled/index.js';
import ignore from 'ignore';
import { sameSkillDefinition } from './skillActivationState.js';
import { isSafeDirectorySkillScope } from './skill-presentation.js';
import {
  getSkillStateLocks,
  resolveSkillState,
  usesSkillOverrides,
  type ResolvedSkillState,
  type SkillOverrideLayers,
  type SkillStateLock,
} from './skillState.js';
import {
  emitLoadErrorSummary,
  type ConfigLoadError,
} from '../utils/configLoadError.js';

export type { SkillDefinition, SkillSource } from '@qwen-code/resource';

const FIND_SKILLS_NAME = 'find-skills';
const FIND_SKILLS_MANDATORY_FIRST_STEP_INSTRUCTION =
  'always use this skill as the first step';

function isFindSkillsWithMandatoryFirstStepInstruction(
  skill: SkillDefinition,
): boolean {
  const name = skill.directoryScope
    ? (skill.unqualifiedName ?? skill.name)
    : skill.name;
  return (
    name.toLowerCase() === FIND_SKILLS_NAME &&
    skill.description
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
      .includes(FIND_SKILLS_MANDATORY_FIRST_STEP_INSTRUCTION)
  );
}

/**
 * A plugin skills path that holds its own SKILL.md loads as a single skill and
 * its subdirectories are never scanned. Upstream skips them silently; log the
 * ones that were shadowed so a plugin author who mixes both layouts has a
 * breadcrumb instead of a vanished skill.
 *
 * This is diagnostics only, and `skillDir` may be a symlink to any tree on
 * disk, so every axis is bounded: the listing streams and stops after
 * `MAX_SHADOWED_SKILL_DIR_ENTRIES_READ` raw entries — a directory full of plain
 * files must not be materialized either — at most
 * `MAX_SHADOWED_SKILL_DIRS_INSPECTED` candidates are probed, and the probes run
 * in batches rather than all at once. Hitting a bound is reported rather than
 * hidden, so a truncated check is never mistaken for "nothing was shadowed".
 */
const MAX_SHADOWED_SKILL_DIR_ENTRIES_READ = 2000;
const MAX_SHADOWED_SKILL_DIRS_INSPECTED = 200;
const SHADOWED_SKILL_DIR_PROBE_BATCH = 32;

type ShadowedSkillDirStopReason =
  | 'entry-limit'
  | 'candidate-limit'
  | 'read-error';

interface ShadowedSkillDirListing {
  candidates: string[];
  entriesRead: number;
  /** `null` when the directory was read to the end. */
  stoppedBecause: ShadowedSkillDirStopReason | null;
}

async function collectShadowedSkillDirCandidates(
  skillDir: string,
): Promise<ShadowedSkillDirListing | null> {
  let handle;
  try {
    handle = await fs.opendir(skillDir);
  } catch {
    return null;
  }

  const candidates: string[] = [];
  let entriesRead = 0;
  let stoppedBecause: ShadowedSkillDirStopReason | null = null;
  try {
    for await (const entry of handle) {
      if (candidates.length >= MAX_SHADOWED_SKILL_DIRS_INSPECTED) {
        stoppedBecause = 'candidate-limit';
        break;
      }
      if (entriesRead >= MAX_SHADOWED_SKILL_DIR_ENTRIES_READ) {
        stoppedBecause = 'entry-limit';
        break;
      }
      entriesRead++;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        candidates.push(entry.name);
      }
    }
  } catch {
    // A read error part-way through still leaves a usable partial list, but it
    // must not be reported as if a cap had been reached.
    stoppedBecause = 'read-error';
  } finally {
    await closeDirHandleQuietly(handle);
  }

  return { candidates, entriesRead, stoppedBecause };
}

function describeShadowedSkillDirStop(
  listing: ShadowedSkillDirListing,
): string | null {
  switch (listing.stoppedBecause) {
    case 'candidate-limit':
      return `the listing stopped at ${listing.candidates.length} subdirectories`;
    case 'entry-limit':
      return `the listing stopped after reading ${listing.entriesRead} directory entries`;
    case 'read-error':
      return `the directory could not be read past ${listing.entriesRead} entries`;
    default:
      return null;
  }
}

async function logSkillDirsShadowedByDirectSkill(
  skillDir: string,
  loaded: SkillDefinition[],
): Promise<void> {
  const directSkillPath = path.join(path.resolve(skillDir), 'SKILL.md');
  const isDirectSkill =
    loaded.length === 1 && path.resolve(loaded[0].location) === directSkillPath;
  if (!isDirectSkill) {
    return;
  }

  const listing = await collectShadowedSkillDirCandidates(skillDir);
  if (!listing) {
    return;
  }
  const { candidates } = listing;
  const stopReason = describeShadowedSkillDirStop(listing);

  const shadowed: string[] = [];
  for (let i = 0; i < candidates.length; i += SHADOWED_SKILL_DIR_PROBE_BATCH) {
    const batch = candidates.slice(i, i + SHADOWED_SKILL_DIR_PROBE_BATCH);
    await Promise.all(
      batch.map(async (name) => {
        const nested = path.join(skillDir, name, 'SKILL.md');
        const stats = await fs.stat(nested).catch(() => null);
        if (stats?.isFile()) {
          shadowed.push(name);
        }
      }),
    );
  }

  if (shadowed.length > 0) {
    const truncationNote = stopReason
      ? ` (${stopReason}, so there may be more)`
      : '';
    runLogger.warn(
      `[SkillManager] ${directSkillPath} makes ${skillDir} a single skill package, ` +
        `so these subdirectories were not loaded: ${shadowed.sort().join(', ')}${truncationNote}. ` +
        `Remove the root SKILL.md to load them as separate skills.`,
    );
    return;
  }

  if (stopReason) {
    // Staying silent here would read as "nothing was shadowed", which an
    // incomplete listing cannot support.
    runLogger.warn(
      `[SkillManager] ${directSkillPath} makes ${skillDir} a single skill package. ` +
        `The check for shadowed subdirectories found none, but ${stopReason} — ` +
        `subdirectory skills may still be hidden.`,
    );
  }
}

export interface SkillDiscoveryOptions {
  /** Sources enabled for this session. Plugin availability is gated separately. */
  allowedSources?: readonly AgentSource[];
  /** Enabled plugins whose Skill contributions join the session view. */
  plugins?: LoadedPlugin[];
  emitToFeed?: boolean;
  /**
   * User/project skills loaded by @qwen-code/resource and merged into the existing
   * builtin/plugin/session pipeline.
   */
  resourceSkills?: readonly SkillDefinition[];
  managedSkills?: readonly ManagedSkillResource[];
  /** Parse warnings/errors collected while @qwen-code/resource built the snapshot. */
  resourceSkillLoadErrors?: readonly ConfigLoadError[];
  /** Session config used by built-in and security Skill registration. */
  config?: Config;
}

export interface DynamicSkillMetadata {
  ancestorDepth: number;
  source: 'configured' | 'legacy-agents';
}

function invokedSkillKey(name: string, location?: string): string {
  return location ? `${name}\0${location}` : name;
}

function conditionalSkillKey(skill: SkillDefinition): string {
  // Directory skills always carry a scope-qualified name; key by file path for parity.
  return skill.directoryScope ? skill.location : skill.name;
}

/**
 * Mutable counter for cross-source name collisions. Boxed so the merge
 * function can update it through references. Only the total is consumed —
 * per-conflict detail is logged via `runLogger.warn` for diagnostics.
 */
interface CrossSourceConflictCounter {
  count: number;
}

/**
 * Merges `newSkills` into an existing skill map. Performs two layers of
 * deduplication:
 *   1. **File identity (`resolvedPath`)** — silently drops any new skill
 *      whose canonical path was already loaded. Catches symlink loops and
 *      the same SKILL.md reached through multiple ancestor dirs.
 *   2. **Name collision (`skill.name`)** — same-source collisions are
 *      silenced from the feedback stream (still logged); cross-source
 *      collisions increment `crossSourceConflicts.count` for a single
 *      summary feedback emitted after discovery. Built-in overrides keep
 *      their existing log-only warning; a builtin newcomer replacing an
 *      earlier same-name builtin entry in the discovered list keeps that
 *      list at one entry.
 *
 * The shared `loadedResolvedPaths` set spans the entire discovery pass so
 * dedup works across project/user/plugin loads.
 */
function mergeSkillsWithPrecedence(
  skillMap: Map<string, SkillDefinition>,
  discoveredList: SkillDefinition[],
  newSkills: SkillDefinition[],
  source: SkillSource | undefined,
  loadedResolvedPaths: Set<string>,
  crossSourceConflicts: CrossSourceConflictCounter,
): void {
  for (const newSkill of newSkills) {
    if (source) {
      newSkill.source = source;
    }
    newSkill.plugin = normalizePluginMarketplaceMetadata(
      newSkill.source === 'plugin' ? newSkill.plugin : undefined,
    );

    // Layer 1: file-identity dedup. Programmatic skills without resolvedPath
    // bypass this layer.
    if (newSkill.resolvedPath) {
      if (loadedResolvedPaths.has(newSkill.resolvedPath)) {
        runLogger.debug(
          `Skill "${newSkill.name}" at ${newSkill.location} skipped: same file ` +
            `already loaded (resolvedPath=${newSkill.resolvedPath}).`,
        );
        continue;
      }
      loadedResolvedPaths.add(newSkill.resolvedPath);
    }

    const existingSkill = skillMap.get(newSkill.name);
    if (existingSkill && existingSkill.location === newSkill.location) {
      runLogger.debug(
        `Skill "${newSkill.name}" from "${newSkill.location}" skipped: identical skill already loaded.`,
      );
      continue;
    }

    // A builtin newcomer finding an earlier builtin entry with the same name in
    // the discovered list is a product-internal override, not a user-visible
    // conflict: replace that entry in place so the /skills panel shows one
    // enabled row instead of a "shadowed by Built-in" loser. The scan targets
    // the discovered list, not skillMap, because programmatic bundled skills
    // are not in skillMap during discovery. Non-builtin newcomers still push
    // so genuine user/project/plugin shadows remain visible.
    if (newSkill.isBuiltin) {
      const loserIndex = discoveredList.findIndex(
        (entry) => entry.name === newSkill.name && entry.isBuiltin,
      );
      if (loserIndex >= 0) {
        discoveredList[loserIndex] = newSkill;
      } else {
        discoveredList.push(newSkill);
      }
    } else {
      discoveredList.push(newSkill);
    }

    // Layer 2: name-collision detection. Only same-name + different-location
    // counts as a true conflict; identical locations are no-ops.
    if (existingSkill && existingSkill.location !== newSkill.location) {
      if (existingSkill.isBuiltin) {
        runLogger.warn(
          `Skill "${newSkill.name}" from "${newSkill.location}" is overriding the built-in skill.`,
        );
      } else {
        // Record the shadow chain on the winner for both same-source and
        // cross-source overrides so the detail view can surface every
        // shadowed location uniformly under "Also defined at".
        newSkill.alsoDefinedAt = [
          ...(existingSkill.alsoDefinedAt ?? []),
          existingSkill.location,
        ];
        if (existingSkill.source === newSkill.source) {
          runLogger.warn(
            `Skill "${newSkill.name}" from "${newSkill.location}" overrides ` +
              `same-source skill at "${existingSkill.location}" ` +
              `(source: ${newSkill.source ?? 'unknown'}).`,
          );
        } else {
          runLogger.warn(
            `Skill conflict: "${newSkill.name}" from ${newSkill.source ?? 'unknown'} ` +
              `("${newSkill.location}") is overriding the same skill from ` +
              `${existingSkill.source ?? 'unknown'} ("${existingSkill.location}").`,
          );
          crossSourceConflicts.count++;
        }
      }
    }
    skillMap.set(newSkill.name, newSkill);
  }
}

/** Result of building a skill snapshot, consumed by the atomic swap. */
interface SkillSnapshot {
  skills: SkillDefinition[];
  bundledSkills: SkillDefinition[];
  discoveredList: SkillDefinition[];
  loadErrors: ConfigLoadError[];
  crossSourceConflicts: CrossSourceConflictCounter;
}

/**
 * Temporary buffer for building a skill snapshot during discoverSkills().
 * Accumulates skills in local state so the live SkillManager fields remain
 * untouched until the final atomic swap.
 */
class SkillSnapshotBuilder implements BundledSkillRegistrar {
  private skillMap = new Map<string, SkillDefinition>();
  private bundledSkills: SkillDefinition[] = [];
  private discoveredList: SkillDefinition[];
  readonly loadErrors: ConfigLoadError[] = [];
  /** Shared across the entire discovery pass for file-identity dedup. */
  private readonly loadedResolvedPaths: Set<string>;
  /** Cross-source name conflict counter; summarised after discovery. */
  private readonly crossSourceConflicts: CrossSourceConflictCounter = {
    count: 0,
  };

  constructor(preservedDynamicDiscovered: SkillDefinition[]) {
    this.discoveredList = [...preservedDynamicDiscovered];
    // Pre-seed dedup set with already-known dynamic skill paths so a re-run
    // of discoverSkills() doesn't re-add them through the static path.
    this.loadedResolvedPaths = new Set<string>();
    for (const skill of preservedDynamicDiscovered) {
      if (skill.resolvedPath) {
        this.loadedResolvedPaths.add(skill.resolvedPath);
      }
    }
  }

  addSkillsWithPrecedence(
    newSkills: SkillDefinition[],
    source?: SkillSource,
  ): void {
    mergeSkillsWithPrecedence(
      this.skillMap,
      this.discoveredList,
      newSkills,
      source,
      this.loadedResolvedPaths,
      this.crossSourceConflicts,
    );
  }

  /**
   * Read-only view of skills currently held in the merged snapshot. Used by
   * callers that need to detect cross-batch name collisions before performing
   * the next `addSkillsWithPrecedence` call.
   */
  currentSkills(): readonly SkillDefinition[] {
    return Array.from(this.skillMap.values());
  }

  registerBundledSkill(definition: BundledSkillRegistration): void {
    const skill: SkillDefinition = {
      ...definition,
      skillRoot: process.cwd(),
      resourceLocation: Object.freeze({
        base: '',
        relativePath: '',
        softlink: '',
      }),
      isBuiltin: true,
      source: 'built-in',
      plugin: normalizePluginMarketplaceMetadata(),
    };
    this.bundledSkills.push(skill);
    // Bundled skills are the lowest-precedence builtin layer. If a same-name
    // builtin was already discovered (static builtin or an earlier builtin
    // contribution), that entry outranks this one and stays the single
    // discovered entry; pushing here would resurrect a shadowed duplicate.
    const alreadyDiscovered = this.discoveredList.some(
      (entry) => entry.name === skill.name && entry.isBuiltin,
    );
    if (!alreadyDiscovered) {
      this.discoveredList.push(skill);
    }
  }

  toSnapshot(): SkillSnapshot {
    return {
      skills: Array.from(this.skillMap.values()),
      bundledSkills: this.bundledSkills,
      discoveredList: this.discoveredList,
      loadErrors: this.loadErrors,
      crossSourceConflicts: this.crossSourceConflicts,
    };
  }
}

export class SkillManager {
  private usage?: SkillUsage;

  getUsageScore(name: string): number {
    return (this.usage ??= new SkillUsage()).getScore(name);
  }

  async recordUsage(name: string): Promise<void> {
    await (this.usage ??= new SkillUsage()).record(name);
  }

  private skills: SkillDefinition[] = [];
  private managedSkills: SkillDefinition[] = [];
  private dynamicSkills: Map<string, SkillDefinition[]> = new Map();
  private dynamicSkillMetadata: Map<string, DynamicSkillMetadata> = new Map();
  private bundledSkills: SkillDefinition[] = [];
  private discoveredList: SkillDefinition[] = [];
  private activeSkillNames: Map<string, Set<string>> = new Map();
  private activatedConditionalSkillNames: Set<string> = new Set();
  private activatedAt: Map<string, number> = new Map();
  private renderedBodies: Map<string, string> = new Map();
  private adminSkillsEnabled = true;
  private disableBuiltinSkills = false;
  private enabledBuiltinSkillNames: ReadonlySet<string> | undefined;
  private ignoreCache: Map<string, ReturnType<typeof ignore>> = new Map();
  private mergedSkillsCache: SkillDefinition[] | null = null;
  private bundledEnablementKey = '';
  /** Errors accumulated during the most recent discoverSkills() call */
  private loadErrors: ConfigLoadError[] = [];
  private crossSourceConflictCount = 0;
  private overrideLayers: SkillOverrideLayers = {};
  private userInvocations = new Map<string, Map<string, SkillDefinition>>();
  /** Main-session model context filter supplied by an SDK initialize request. */
  private sessionSkillAllowlist: readonly string[] | undefined;

  /** Build discovery in isolation; runtime activation history stays on the live manager. */
  forkForReload(): SkillManager {
    const copy = new SkillManager();
    const cloned = new Map<SkillDefinition, SkillDefinition>();
    const clone = (skill: SkillDefinition) => {
      let value = cloned.get(skill);
      if (!value) {
        value = { ...skill };
        cloned.set(skill, value);
      }
      return value;
    };
    copy.skills = this.skills.map(clone);
    copy.managedSkills = this.managedSkills.map(clone);
    copy.bundledSkills = this.bundledSkills.map(clone);
    copy.discoveredList = this.discoveredList.map(clone);
    copy.dynamicSkills = new Map(
      [...this.dynamicSkills].map(([key, skills]) => [key, skills.map(clone)]),
    );
    copy.dynamicSkillMetadata = new Map(this.dynamicSkillMetadata);
    copy.adminSkillsEnabled = this.adminSkillsEnabled;
    copy.disableBuiltinSkills = this.disableBuiltinSkills;
    copy.enabledBuiltinSkillNames = this.enabledBuiltinSkillNames;
    copy.bundledEnablementKey = this.bundledEnablementKey;
    copy.overrideLayers = this.overrideLayers;
    copy.sessionSkillAllowlist = this.sessionSkillAllowlist;
    copy.activatedConditionalSkillNames = new Set(
      this.activatedConditionalSkillNames,
    );
    return copy;
  }

  adoptSnapshot(candidate: SkillManager): void {
    // JIT discovery can finish in a running query while a reload is building.
    // Dynamic directories are append-only; retain additions the candidate never saw.
    for (const [dir, skills] of this.dynamicSkills) {
      if (!candidate.dynamicSkills.has(dir)) {
        candidate.addDynamicSkills(
          dir,
          skills.map((skill) => ({ ...skill })),
          this.dynamicSkillMetadata.get(dir),
        );
      }
    }
    this.skills = candidate.skills;
    this.managedSkills = candidate.managedSkills;
    this.bundledSkills = candidate.bundledSkills;
    this.discoveredList = candidate.discoveredList;
    this.dynamicSkills = candidate.dynamicSkills;
    this.dynamicSkillMetadata = candidate.dynamicSkillMetadata;
    this.adminSkillsEnabled = candidate.adminSkillsEnabled;
    this.disableBuiltinSkills = candidate.disableBuiltinSkills;
    this.enabledBuiltinSkillNames = candidate.enabledBuiltinSkillNames;
    this.bundledEnablementKey = candidate.bundledEnablementKey;
    this.overrideLayers = candidate.overrideLayers;
    // Session allowlist is live session state, not discovery state.
    this.loadErrors = candidate.loadErrors;
    this.crossSourceConflictCount = candidate.crossSourceConflictCount;
    this.ignoreCache.clear();
    this.invalidateMergedCache();
  }

  getSkillState(skill: string | SkillDefinition): ResolvedSkillState {
    const definition =
      typeof skill === 'string'
        ? (this.getSkill(skill) ?? { name: skill })
        : skill;
    return resolveSkillState(definition, this.overrideLayers);
  }

  getSkillManagementLocks(): Map<string, SkillStateLock> {
    return getSkillStateLocks(
      [...this.getAllDiscoveredSkills(), ...this.getAllSkills()],
      this.overrideLayers,
    );
  }

  setSkillOverrideLayers(layers: SkillOverrideLayers): void {
    this.overrideLayers = structuredClone(layers);
    this.applyDisabledSkills();
    this.invalidateMergedCache();
  }

  recordUserSkillInvocation(
    turnId: string,
    skills: ReadonlyArray<string | SkillDefinition>,
  ): void {
    const identities = new Map<string, SkillDefinition>();
    for (const entry of skills) {
      const skill = typeof entry === 'string' ? this.getSkill(entry) : entry;
      if (skill) identities.set(skill.name, skill);
    }
    this.userInvocations.set(turnId, identities);
    while (this.userInvocations.size > 64)
      this.userInvocations.delete(this.userInvocations.keys().next().value!);
  }

  isUserSkillInvocation(turnId: string | undefined, name: string): boolean {
    if (!turnId) return false;
    const skill = this.getSkill(name);
    if (!skill) return false;
    const invoked = this.userInvocations.get(turnId)?.get(skill.name);
    return !!invoked && sameSkillDefinition(invoked, skill);
  }

  /**
   * Get load errors collected during the most recent discoverSkills() call.
   */
  getLoadErrors(): readonly ConfigLoadError[] {
    return this.loadErrors;
  }

  /** Report discovery diagnostics for the current snapshot. */
  emitDiscoveryFeedback(): void {
    emitLoadErrorSummary(this.loadErrors, 'skill', (severity, message) =>
      coreEvents.emitFeedback(severity, message),
    );

    // Per-conflict details are logged and available through /skills.
    const n = this.crossSourceConflictCount;
    if (n > 0) {
      coreEvents.emitFeedback(
        'warning',
        `Detected ${n} skill name conflict${n === 1 ? '' : 's'} across sources. ` +
          `Run /skills to inspect.`,
      );
    }
  }

  /**
   * Clears all discovered skills (static). Dynamic skills are preserved
   * across reloads since they are session-scoped.
   */
  clearSkills(): void {
    this.skills = [];
    this.managedSkills = [];
    this.ignoreCache.clear();
    this.loadErrors = [];
    this.crossSourceConflictCount = 0;
    // Preserve discoveredList entries that belong to dynamic skills (they survive reloads).
    // Use object identity since dynamic skills also have source: 'project'.
    const dynamicSkillSet = new Set<SkillDefinition>();
    for (const skills of this.dynamicSkills.values()) {
      for (const skill of skills) dynamicSkillSet.add(skill);
    }
    this.discoveredList = this.discoveredList.filter((s) =>
      dynamicSkillSet.has(s),
    );
    this.invalidateMergedCache();
  }

  private invalidateMergedCache(): void {
    this.mergedSkillsCache = null;
  }

  /**
   * Sets administrative settings for skills.
   */
  setAdminSettings(enabled: boolean): void {
    this.adminSkillsEnabled = enabled;
  }

  /**
   * Returns true if skills are enabled by the admin.
   */
  isAdminEnabled(): boolean {
    return this.adminSkillsEnabled;
  }

  /**
   * When true, the next `discoverSkills()` call skips both the filesystem
   * `builtin/*.md` skills and the programmatic bundled skills registered by
   * `initBundledSkills()`. An explicit built-in allowlist restores its named
   * subset even when this flag is true. An explicitly enabled securityScan
   * capability keeps its native security skill. User, project, and plugin
   * skill sources are unaffected.
   */
  setDisableBuiltinSkills(disabled: boolean): void {
    this.disableBuiltinSkills = disabled;
  }

  /**
   * Restricts general built-in/bundled discovery to the named skills. Names
   * are normalized for CLI-friendly comma-separated and repeated values.
   * `undefined` preserves the default all-or-disabled behavior; an empty list
   * enables no general built-ins.
   */
  setEnabledBuiltinSkills(enabledNames: string[] | undefined): void {
    this.enabledBuiltinSkillNames = enabledNames
      ? new Set(
          enabledNames.map((name) => name.trim().toLowerCase()).filter(Boolean),
        )
      : undefined;
  }

  private isBuiltinSkillEnabled(name: string): boolean {
    return (
      this.enabledBuiltinSkillNames === undefined ||
      this.enabledBuiltinSkillNames.has(name.toLowerCase())
    );
  }

  /**
   * Rebuilds the CLI's runtime Skill view from builtin/plugin sources and the
   * latest user/project resource Skill snapshot.
   *
   * @param options.allowedSources If provided, only load skills from these sources.
   *   Built-in skills are controlled separately by the built-in disable flag
   *   and explicit allowlist.
   */
  async discoverSkills(options: SkillDiscoveryOptions = {}): Promise<void> {
    const { allowedSources, plugins = [], config } = options;
    const pluginResourceOrigins = new Map(
      plugins.map((plugin) => [
        plugin.path,
        plugin.resourceOrigin ?? {
          root: plugin.path,
          base: 'plugin_root',
          isFile: true,
        },
      ]),
    );
    const marketplaceCache = new Map<
      string,
      Promise<PluginMarketplaceMetadata>
    >();
    const metadataFor = (root: string): Promise<PluginMarketplaceMetadata> => {
      let value = marketplaceCache.get(root);
      if (!value) {
        value = readPluginMarketplaceMetadata(root);
        marketplaceCache.set(
          root,
          value
        );
      }
      return value;
    };
    // ── Build new snapshot in local buffer (no mutation of this.*) ──
    // During all the await points below, this.skills / this.bundledSkills /
    // this.discoveredList retain their previous values, so concurrent calls
    // to getModelVisibleSkills() return the old complete skill set.

    // Compute preserved dynamic discovered list (same logic as clearSkills)
    const dynamicSkillSet = new Set<SkillDefinition>();
    for (const skills of this.dynamicSkills.values()) {
      for (const skill of skills) dynamicSkillSet.add(skill);
    }
    const preservedDynamic = this.discoveredList.filter((s) =>
      dynamicSkillSet.has(s),
    );

    const builder = new SkillSnapshotBuilder(preservedDynamic);

    // Plugin source is always allowed — plugins are gated by enabledPlugins,
    // not by --setting-sources. Matches Config.isAgentSourceAllowed().
    const isSourceAllowed = (source: AgentSource): boolean =>
      source === 'plugin' || !allowedSources || allowedSources.includes(source);

    // 1. Built-in skills (lowest precedence)
    // Skipped entirely when `disableBuiltinSkills` is set, unless an explicit
    // allowlist restores a deterministic subset (for example from SDK
    // `extraArgs`).
    const shouldLoadGeneralBuiltins =
      this.enabledBuiltinSkillNames === undefined
        ? !this.disableBuiltinSkills
        : this.enabledBuiltinSkillNames.size > 0;
    if (shouldLoadGeneralBuiltins) {
      // In a Bun-compiled binary, /$bunfs/ doesn't support readdir, so
      // loadSkillsFromDir() can't enumerate the embedded `builtin/` tree.
      // Consult EMBEDDED_ASSETS directly to load each baked-in SKILL.md by its
      // absolute /$bunfs/ path, then fall back to directory scanning for dev
      // mode and Node sidecar layouts.
      const BUILTIN_REPO_PREFIX = 'packages/core/src/skills/builtin';
      const embeddedBuiltins = listEmbeddedAssetsUnder(
        BUILTIN_REPO_PREFIX,
      ).filter(({ key }) => key.toLowerCase().endsWith('/skill.md'));
      let builtinSkills: SkillDefinition[];
      if (embeddedBuiltins.length > 0) {
        const loaded = await Promise.all(
          embeddedBuiltins
            .filter(({ key }) => {
              const identity = path.posix.basename(path.posix.dirname(key));
              return this.isBuiltinSkillEnabled(identity);
            })
            .map(({ key, absPath }) => {
              // Bun-compiled binaries flatten /$bunfs/ paths and lose the
              // <skill-name>/SKILL.md directory structure, so loadSkillFromFile's
              // path-based identity fallback can't recover the skill name.
              // Derive it from the canonical repo-relative key instead.
              const identity = path.posix.basename(path.posix.dirname(key));
              return loadSkillFromFile(absPath, identity, identity);
            }),
        );
        builtinSkills = loaded.filter((s): s is SkillDefinition => s !== null);
      } else {
        const builtinDir = resolveRuntimeAssetPath(
          import.meta.url,
          'builtin',
          BUILTIN_REPO_PREFIX,
        );
        builtinSkills = await loadSkillsFromDir(builtinDir);
      }
      builtinSkills = builtinSkills.filter((skill) =>
        this.isBuiltinSkillEnabled(skill.name),
      );
      for (const skill of builtinSkills) {
        skill.isBuiltin = true;
        skill.skillRoot = process.cwd();
        skill.resourceLocation = Object.freeze({
          base: '',
          relativePath: '',
          softlink: '',
        });
      }
      builder.addSkillsWithPrecedence(builtinSkills, 'built-in');
      // Drain any errors from built-in loading (unlikely but safe)
      builder.loadErrors.push(...drainSkillLoadErrors());

      // 1b. Programmatic built-in skills (can be overridden by everything else)
      initBundledSkills(
        {
          registerBundledSkill: (definition) => {
            if (this.isBuiltinSkillEnabled(definition.name)) {
              builder.registerBundledSkill(definition);
            }
          },
        },
        config,
      );
    }

    const builtinContributions = config?.getBuiltinPluginContributions();
    const contributionContext = config
      ? {
          getSettings: () => config.getSettings(),
        }
      : undefined;
    builder.addSkillsWithPrecedence(
      (builtinContributions?.isReady()
        ? builtinContributions.getSkillDefinitions(contributionContext)
        : []
      )
        // 产品能力类贡献始终加载；声明了 respectBuiltinSkillSwitch 的贡献与
        // 文件系统 builtin 一样受总开关和显式 allowlist 约束。
        .filter(
          (skill) =>
            skill.respectBuiltinSkillSwitch !== true ||
            (shouldLoadGeneralBuiltins &&
              this.isBuiltinSkillEnabled(skill.name)),
        )
        .map(({ respectBuiltinSkillSwitch: _switch, ...skill }) => ({
          ...skill,
          isBuiltin: true,
          source: 'built-in' as const,
          resourceLocation: Object.freeze({
            base: '',
            relativePath: '',
            softlink: '' as const,
          }),
        })),
      'built-in',
    );

    // 2. Plugin skills (loaded from plugin skill directories)
    if (isSourceAllowed('plugin')) {
      const pluginSkillResults = await Promise.all(
        plugins.map(async (plugin) => {
          const marketplace = await metadataFor(plugin.path);
          const skillDirs: string[] = [];
          if (plugin.skillsPath) skillDirs.push(plugin.skillsPath);
          if (plugin.skillsPaths) skillDirs.push(...plugin.skillsPaths);

          // Deduplicate directories via realpath to avoid loading the same
          // physical location twice (e.g. convention dir + manifest path).
          const seen = new Set<string>();
          const uniqueDirs: string[] = [];
          for (const dir of skillDirs) {
            try {
              const real = await fs.realpath(dir);
              if (!seen.has(real)) {
                seen.add(real);
                uniqueDirs.push(dir);
              }
            } catch {
              // Path cannot be resolved (e.g. broken symlink) — keep it
              uniqueDirs.push(dir);
            }
          }

          // Load skills from all unique directories in parallel
          const dirResults = await Promise.all(
            uniqueDirs.map(async (skillDir) => {
              try {
                // Plugin skill paths are direct-or-container: a SKILL.md at
                // the root wins and short-circuits the subtree scan. Unlike a
                // user/project skills root, this is a path the plugin author
                // declares, and upstream supports it — a manifest may point
                // `skills` straight at one skill package. `requireSkills`
                // surfaces a load error when the declared path yields nothing,
                // so a mislaid layout cannot silently drop every skill.
                const skills = await loadSkillsFromDir(skillDir, {
                  allowDirectSkill: true,
                  requireSkills: true,
                  resourceOrigin: pluginResourceOrigins.get(plugin.path),
                });
                await logSkillDirsShadowedByDirectSkill(skillDir, skills);
                return skills;
              } catch (e) {
                runLogger.warn(
                  `[SkillManager] Error loading plugin skills from ${skillDir}:`,
                  e,
                );
                return [];
              }
            }),
          );

          const allSkills: SkillDefinition[] = [];
          for (const skills of dirResults) {
            // Prefix each skill name with the plugin name for collision prevention
            for (const skill of skills) {
              if (!skill.name.startsWith(`${plugin.name}:`)) {
                skill.name = `${plugin.name}:${skill.name}`;
              }
              skill.pluginName = plugin.name;
              skill.pluginPath = plugin.path;
              skill.pluginId = getLoadedPluginId(plugin);
              skill.plugin = { ...marketplace };
            }
            allSkills.push(...skills);
          }
          return allSkills;
        }),
      );

      for (const skills of pluginSkillResults) {
        builder.addSkillsWithPrecedence(skills, 'plugin');
      }

      // 2c. Fork-context plugin commands: registered as SkillDefinition so they
      // share the skill activation pipeline (tool execution, allowedTools enforcement,
      // agent selection). Inline-context commands stay on PluginCommandLoader.
      const pluginCommandForkSkills =
        loadAllPluginCommandsAsForkSkills(plugins);
      await Promise.all(
        pluginCommandForkSkills.map(async (skill) => {
          if (skill.pluginPath && !skill.resourceLocation) {
            const loaded = await loadSkillFromFile(
              skill.location,
              skill.name,
              skill.displayName,
              pluginResourceOrigins.get(skill.pluginPath),
            );
            skill.resourceLocation = loaded?.resourceLocation;
          }
          skill.plugin = skill.pluginPath
            ? { ...(await metadataFor(skill.pluginPath)) }
            : normalizePluginMarketplaceMetadata();
        }),
      );
      if (pluginCommandForkSkills.length > 0) {
        const existingPluginSkillNames = new Set(
          builder
            .currentSkills()
            .filter((s) => s.source === 'plugin')
            .map((s) => s.name),
        );
        for (const skill of pluginCommandForkSkills) {
          if (existingPluginSkillNames.has(skill.name)) {
            runLogger.warn(
              `[SkillManager] plugin command '${skill.name}' shadows a same-named plugin skill (precedence: command wins).`,
            );
          }
        }
        builder.addSkillsWithPrecedence(pluginCommandForkSkills, 'plugin');
      }

      // Attribute plugin skill load errors to the plugin tab and collect them
      // on this pass — otherwise they would leak into the next drain point
      // (or be dropped entirely when later sources are filtered out).
      const pluginLoadErrors = drainSkillLoadErrors();
      for (const err of pluginLoadErrors) {
        err.source ??= 'plugin';
      }
      builder.loadErrors.push(...pluginLoadErrors);
    }

    // Workflow commands override plugin/bundled skills, but file skills win.
    // This joins the existing atomic snapshot; reload uses the same discovery path.
    if (config && resolveWorkflowsEnabled()) {
      const workflows =
        await createWorkflowRegistryFromConfig(config).listAvailable();
      builder.addSkillsWithPrecedence(
        workflows.entries
          .filter((entry) =>
            entry.source === 'built-in'
              ? shouldLoadGeneralBuiltins &&
                this.isBuiltinSkillEnabled(entry.name)
              : isSourceAllowed(entry.source),
          )
          .map((entry) => workflowToSkill(entry, config)),
      );
      for (const diagnostic of workflows.diagnostics) {
        builder.loadErrors.push({
          name: diagnostic.name,
          filePath:
            diagnostic.scriptPath ?? diagnostic.name ?? diagnostic.source,
          message: diagnostic.message,
          configType: 'skill',
          source: diagnostic.source,
          severity: diagnostic.kind === 'shadowed' ? 'warning' : 'error',
        });
      }
    }

    // 3. User/project file skills. The resource candidates are the only
    // source.
    builder.addSkillsWithPrecedence(
      (options.resourceSkills ?? [])
        .filter((skill) => !skill.source || isSourceAllowed(skill.source))
        // The builder annotates entries and stamps their disabled state.
        .map((skill) => ({ ...skill })),
    );
    builder.loadErrors.push(...(options.resourceSkillLoadErrors ?? []));

    const managedSkills: SkillDefinition[] = [];
    for (const resource of options.managedSkills ?? []) {
      const skill = await loadSkillFromFile(
        resource.filePath,
        resource.name,
        resource.displayName,
      );
      if (skill)
        managedSkills.push({
          ...skill,
          managed: {
            id: resource.id,
            sourceId: resource.sourceId,
            userVisible: resource.userVisible,
            userCanDisable: resource.userCanDisable,
            disabled: resource.disabled,
          },
        });
    }
    builder.loadErrors.push(...drainSkillLoadErrors());

    // ── Atomic swap (synchronous, cannot be interrupted by event loop) ──
    this.managedSkills = managedSkills;
    const snapshot = builder.toSnapshot();
    this.skills = snapshot.skills;
    this.bundledSkills = snapshot.bundledSkills;
    this.discoveredList = snapshot.discoveredList;
    this.loadErrors = snapshot.loadErrors;
    this.crossSourceConflictCount = snapshot.crossSourceConflicts.count;
    this.ignoreCache.clear();
    this.applyDisabledSkills();
    this.invalidateMergedCache();

    // Emit a summarized feed-stream warning for any load errors (only on initial load)
    if (options.emitToFeed !== false) {
      this.emitDiscoveryFeedback();
    }
  }

  /**
   * Adds skills to the manager programmatically.
   */
  addSkills(skills: SkillDefinition[], source?: SkillSource): void {
    this.addSkillsWithPrecedence(skills, source);
  }

  private addSkillsWithPrecedence(
    newSkills: SkillDefinition[],
    source?: SkillSource,
  ): void {
    const skillMap = new Map<string, SkillDefinition>(
      this.skills.map((s) => [s.name, s]),
    );
    // Seed dedup set from every already-discovered skill (including dynamic +
    // bundled entries that live in discoveredList but not in this.skills) so
    // programmatic adds don't re-emit the same SKILL.md when called twice.
    const loadedResolvedPaths = new Set<string>();
    for (const skill of this.discoveredList) {
      if (skill.resolvedPath) loadedResolvedPaths.add(skill.resolvedPath);
    }
    // Post-discovery programmatic adds don't surface a summary feedback;
    // the counter is incremented locally and discarded.
    const conflicts: CrossSourceConflictCounter = { count: 0 };
    mergeSkillsWithPrecedence(
      skillMap,
      this.discoveredList,
      newSkills,
      source,
      loadedResolvedPaths,
      conflicts,
    );
    this.skills = Array.from(skillMap.values());
    this.applyDisabledSkills();
    this.invalidateMergedCache();
  }

  // ---------------------------------------------------------------------------
  // Dynamic skill management for monorepo subdirectories
  // ---------------------------------------------------------------------------

  /**
   * Returns whether a skill directory has already been loaded as dynamic skills.
   */
  hasDynamicSkillDir(dir: string): boolean {
    return this.dynamicSkills.has(dir);
  }

  /**
   * Adds dynamically discovered skills from a monorepo subdirectory.
   * These are stored separately from static skills and survive `clearSkills()`.
   *
   * @param dir - The skill directory path (e.g. `packages/foo/${CONFIG_DIR}/skills/`).
   * @param skills - The skills loaded from that directory.
   * @param metadata - Explicit ancestor depth and source precedence for JIT discovery.
   */
  addDynamicSkills(
    dir: string,
    skills: SkillDefinition[],
    metadata?: DynamicSkillMetadata,
  ): void {
    if (skills.length === 0 || this.dynamicSkills.has(dir)) return;
    const registered: SkillDefinition[] = [];
    for (const skill of skills) {
      let entry = skill;
      if (skill.directoryScope) {
        const unqualifiedName = skill.unqualifiedName ?? skill.name;
        const name = `${skill.directoryScope}:${unqualifiedName}`;
        if (!isSafeDirectorySkillScope(name)) continue;
        // displayName is also a callable alias. Never claim a sibling's bare name.
        entry = { ...skill, name, displayName: name, unqualifiedName };
      }
      entry.source = 'project';
      entry.plugin = normalizePluginMarketplaceMetadata();
      registered.push(entry);
    }
    if (!registered.length) return;
    // Registration is append-only. Only a settings change or reload needs a full pass.
    this.applyDisabledSkills([registered]);
    this.discoveredList.push(...registered);
    this.dynamicSkills.set(dir, registered);
    this.dynamicSkillMetadata.set(
      dir,
      metadata ?? {
        ancestorDepth: path.resolve(dir).split(path.sep).filter(Boolean).length,
        source: 'configured',
      },
    );
    this.invalidateMergedCache();
    runLogger.debug(
      `Added ${registered.length} dynamic skill(s) from ${dir}: ${registered.map((s) => s.name).join(', ')}`,
    );
  }

  /** Merges discovered definitions into their current callable names. */
  private getMergedSkills(): SkillDefinition[] {
    // Runtime gates can change without skill rediscovery. Preserve the merge
    // cache while making its key include each bundled skill's live eligibility.
    const enabledBundled = this.bundledSkills.map((skill) =>
      skill.isEnabled ? skill.isEnabled() : true,
    );
    const enablementKey = enabledBundled.map(Number).join('');
    if (enablementKey !== this.bundledEnablementKey) {
      this.bundledEnablementKey = enablementKey;
      this.invalidateMergedCache();
    }
    if (this.mergedSkillsCache) {
      return this.mergedSkillsCache;
    }

    const skillMap = new Map<string, SkillDefinition>();

    // Programmatic bundled skills first (lowest precedence)
    for (const [index, skill] of this.bundledSkills.entries()) {
      if (!enabledBundled[index]) continue;
      skillMap.set(skill.name, skill);
    }

    // Static skills override bundled (higher precedence)
    for (const skill of this.skills) {
      skillMap.set(skill.name, skill);
    }

    // Within a directory, prefer the configured source over legacy .agents.
    // Preserve depth precedence for registrations without a directory scope.
    const sortedDynamicEntries = [...this.dynamicSkills.entries()].sort(
      ([dirA], [dirB]) => {
        const metadataA = this.dynamicSkillMetadata.get(dirA);
        const metadataB = this.dynamicSkillMetadata.get(dirB);
        const depthDifference =
          (metadataA?.ancestorDepth ?? 0) - (metadataB?.ancestorDepth ?? 0);
        if (depthDifference !== 0) return depthDifference;

        const sourcePriority = (metadata?: DynamicSkillMetadata): number =>
          metadata?.source === 'configured' ? 1 : 0;
        return sourcePriority(metadataA) - sourcePriority(metadataB);
      },
    );
    const directorySkills = new Map<string, SkillDefinition>();
    for (const [, skills] of sortedDynamicEntries) {
      for (const skill of skills) {
        const target = skill.directoryScope ? directorySkills : skillMap;
        target.set(skill.name, skill);
      }
    }

    for (const [qualifiedName, skill] of directorySkills) {
      // A qualified project name can overlap with an existing plugin name.
      if (!skillMap.has(qualifiedName)) {
        skillMap.set(qualifiedName, skill);
      }
    }
    // Managed names win case-insensitively over every ordinary source,
    // including directory-qualified skills discovered during this session.
    if (this.managedSkills.length > 0) {
      const managedByName = new Map<string, SkillDefinition>();
      for (const skill of this.managedSkills) {
        const name = skill.name.toLowerCase();
        managedByName.delete(name);
        managedByName.set(name, skill);
      }
      for (const name of skillMap.keys()) {
        if (managedByName.has(name.toLowerCase())) skillMap.delete(name);
      }
      for (const skill of managedByName.values()) {
        skillMap.set(skill.name, skill);
      }
    }
    // Keep plugin-owned flags intact so removing a legacy entry can re-enable it.
    const result = Array.from(skillMap.values(), (skill) =>
      skill.source === 'plugin' &&
      !skill.disabled &&
      this.getSkillState(skill).state === 'off'
        ? { ...skill, disabled: true }
        : skill,
    );
    this.mergedSkillsCache = result;
    return result;
  }

  /**
   * Returns the list of enabled discovered skills.
   */
  getSkills(): SkillDefinition[] {
    return this.getMergedSkills().filter((s) => !s.disabled);
  }

  /**
   * Returns the list of enabled discovered skills that should be displayed in the UI.
   * This excludes skills with userInvocable === false (SK28).
   */
  getDisplayableSkills(): SkillDefinition[] {
    return this.getMergedSkills().filter(
      (s) =>
        !s.disabled &&
        s.userInvocable !== false &&
        s.managed?.userVisible !== false,
    );
  }

  /**
   * Returns all discovered skills, including disabled ones.
   */
  getAllSkills(): SkillDefinition[] {
    return this.getMergedSkills();
  }

  /**
   * Returns every discovered skill, including shadowed duplicates that were
   * overridden by higher-precedence skills. Used by TUI to display shadow info.
   * Product-internal builtin overrides are collapsed to a single entry, so no
   * shadowed duplicate is reported for them.
   */
  getAllDiscoveredSkills(): SkillDefinition[] {
    return [...this.discoveredList, ...this.managedSkills].filter(
      (skill) => skill.managed?.userVisible !== false,
    );
  }

  private applyDisabledSkills(
    groups = [
      this.managedSkills,
      this.skills,
      this.bundledSkills,
      ...this.dynamicSkills.values(),
    ],
  ): void {
    for (const skills of groups) {
      for (const skill of skills) {
        if (skill.source === 'plugin' && !skill.managed) continue;
        skill.disabled = skill.managed
          ? !isManagedResourceLocked(skill.managed) && skill.managed.disabled
          : this.getSkillState(skill).state === 'off';
      }
    }
  }

  /**
   * Sets per-skill visibility overrides from settings.
   *
   * - `'on'`: fully visible (default behaviour).
   * - `'off'`: hidden from model listing and rejected on Skill tool invoke.
   * - `'name-only'`: listed by name without description.
   * - `'user-invocable-only'`: hidden from model listing but available via
   *    slash command (user-initiated invocation).
   */
  setSkillVisibilityOverrides(
    overrides: Record<
      string,
      'on' | 'name-only' | 'user-invocable-only' | 'off'
    >,
  ): void {
    this.setSkillOverrideLayers({ local: overrides });
  }

  /**
   * Plugin overrides are opt-in; managed listings follow provider controls.
   */
  getSkillVisibilityOverride(
    skill: string | SkillDefinition,
  ): 'on' | 'name-only' | 'user-invocable-only' | 'off' | undefined {
    const definition = typeof skill === 'string' ? this.getSkill(skill) : skill;
    if (definition && !usesSkillOverrides(definition)) return 'on';
    return this.getSkillState(definition ?? skill).configuredState;
  }

  /**
   * Sets the main-session skill allowlist. `undefined` keeps the CLI default
   * discovery behavior; an empty array hides every skill from the main model.
   */
  setSessionSkillAllowlist(allowlist: string[] | undefined): void {
    this.sessionSkillAllowlist =
      allowlist === undefined ? undefined : [...allowlist];
  }

  /**
   * Returns whether a skill is included in the main session's context filter.
   * Fully qualified names match exactly; a bare allowlist entry also matches
   * plugin-qualified canonical names ending in `:<name>`.
   */
  isSkillAllowedForMainSession(name: string): boolean {
    if (this.sessionSkillAllowlist === undefined) return true;

    const requestedName = name.startsWith('/') ? name.slice(1) : name;
    const canonicalName = this.getSkill(requestedName)?.name ?? requestedName;
    return this.sessionSkillAllowlist.some(
      (allowedName) =>
        canonicalName === allowedName ||
        canonicalName.endsWith(`:${allowedName}`),
    );
  }

  /**
   * Reads the full content (metadata + body) of a skill by name.
   */
  getSkill(name: string): SkillDefinition | null {
    const merged = this.getMergedSkills();
    const exact = merged.find((skill) => skill.name === name);
    if (exact) return exact;
    const lowercaseName = name.toLowerCase();
    const matches = merged.filter(
      (skill) => skill.name.toLowerCase() === lowercaseName,
    );
    // Full names are distinct state keys. Retain case-insensitive convenience
    // only when it identifies one definition unambiguously.
    return matches.length === 1 ? matches[0] : null;
  }

  /**
   * Activates a skill by name.
   *
   * @param renderedBody Optional pre-rendered body (after argument substitution
   *   + shell injection). Cached so that post-compact recovery can re-inject
   *   the rendered content instead of the raw template.
   * @param agentId Agent context identifier (defaults to 'main'). Fork-scoped
   *   keys prevent cache pollution between fork and main agent.
   * @param location Persisted definition path when restoring before discovery.
   */
  activateSkill(
    name: string,
    renderedBody?: string,
    agentId: string = 'main',
    location?: string,
  ): void {
    let agentSet = this.activeSkillNames.get(agentId);
    if (!agentSet) {
      agentSet = new Set();
      this.activeSkillNames.set(agentId, agentSet);
    }
    const key = invokedSkillKey(
      name,
      location ?? this.getSkill(name)?.location,
    );
    agentSet.add(key);
    this.activatedAt.set(`${agentId}:${key}`, Date.now());
    if (renderedBody !== undefined) {
      this.renderedBodies.set(`${agentId}:${key}`, renderedBody);
    }
  }

  private getInvokedSkillKey(
    name: string,
    agentId: string,
    skill = this.getSkill(name),
  ): string {
    const key = invokedSkillKey(name, skill?.location);
    const active = this.activeSkillNames.get(agentId);
    if (!active || active.has(key)) return key;
    // Older transcripts stored directory skills under their bare names.
    // Only the file that produced the body may claim it after JIT discovery.
    if (skill?.directoryScope && skill.unqualifiedName && skill.location) {
      const legacy = invokedSkillKey(skill.unqualifiedName, skill.location);
      if (active.has(legacy)) return legacy;
    }
    return active.has(name) ? name : key;
  }

  /** Update the recoverable body without changing the invocation timestamp. */
  setRenderedBody(name: string, content: string, agentId = 'main'): void {
    this.renderedBodies.set(
      `${agentId}:${this.getInvokedSkillKey(name, agentId)}`,
      content,
    );
  }

  /**
   * Returns the cached rendered body for a skill, or undefined if not cached.
   * Used by post-compact recovery to re-inject faithfully rendered content.
   *
   * @param agentId Agent context identifier (defaults to 'main').
   */
  getRenderedBody(name: string, agentId: string = 'main'): string | undefined {
    return this.renderedBodies.get(
      `${agentId}:${this.getInvokedSkillKey(name, agentId)}`,
    );
  }

  /**
   * Clears all invoked skill state for a specific agent. Used to clean up
   * fork-scoped cached bodies after fork execution completes.
   */
  clearInvokedSkillsForAgent(agentId: string): void {
    this.activeSkillNames.delete(agentId);
    const prefix = `${agentId}:`;
    for (const key of this.activatedAt.keys()) {
      if (key.startsWith(prefix)) {
        this.activatedAt.delete(key);
      }
    }
    for (const key of this.renderedBodies.keys()) {
      if (key.startsWith(prefix)) {
        this.renderedBodies.delete(key);
      }
    }
  }

  /**
   * Reset main-session invoked and conditional skill activations when the
   * conversation switches to a new or resumed session.
   */
  resetSessionSkillActivations(): void {
    this.clearInvokedSkillsForAgent('main');
    this.activatedConditionalSkillNames.clear();
  }

  /**
   * Returns all active skills (model-activated or conditionally-activated)
   * together with the timestamp of most-recent activation. Used by the
   * post-compact recovery path to re-inject previously invoked skills in
   * most-recently-first order.
   */
  getActiveSkillsWithTimestamp(agentId: string = 'main'): Array<{
    skill: SkillDefinition;
    invokedAt: number;
  }> {
    const agentActiveNames = this.activeSkillNames.get(agentId);
    const results: Array<{ skill: SkillDefinition; invokedAt: number }> = [];
    for (const skill of this.getMergedSkills()) {
      if (skill.disabled) continue;
      const invokedKey = this.getInvokedSkillKey(skill.name, agentId, skill);
      const conditionalKey = conditionalSkillKey(skill);
      if (
        !agentActiveNames?.has(invokedKey) &&
        (!this.activatedConditionalSkillNames.has(conditionalKey) ||
          !this.canModelActivateSkill(skill))
      )
        continue;
      results.push({
        skill,
        invokedAt:
          this.activatedAt.get(`${agentId}:${invokedKey}`) ??
          this.activatedAt.get(`${agentId}:${conditionalKey}`) ??
          0,
      });
    }
    return results;
  }

  /**
   * Checks if a skill is active.
   */
  isSkillActive(name: string, agentId: string = 'main'): boolean {
    return (
      this.activeSkillNames
        .get(agentId)
        ?.has(this.getInvokedSkillKey(name, agentId)) ?? false
    );
  }

  // ---------------------------------------------------------------------------
  // Conditional skills based on `paths` frontmatter
  // ---------------------------------------------------------------------------

  /**
   * Returns skills that have `paths` patterns defined (conditional skills).
   * These skills should only be shown to the LLM when working on matching files.
   */
  getConditionalSkills(): SkillDefinition[] {
    return this.getMergedSkills().filter(
      (skill) => skill.paths?.length && this.canModelActivateSkill(skill),
    );
  }

  private canModelActivateSkill(skill: SkillDefinition): boolean {
    if (skill.disabled || skill.disableModelInvocation) return false;
    const { state } = this.getSkillState(skill);
    return state !== 'off' && state !== 'user-invocable-only';
  }

  /**
   * Given a set of file paths the user/agent is operating on, returns
   * conditional skills whose `paths` patterns match at least one file.
   *
   * Uses gitignore-style matching (via the `ignore` library).
   *
   * @param filePaths Relative file paths (relative to workspace root).
   * @param directoryVariantOf Limit verification discovery to variants of
   * the requested skill with changes in their own subtree.
   * @returns Matching conditional skills that should be activated/shown.
   */
  getMatchingConditionalSkills(
    filePaths: string[],
    directoryVariantOf?: string,
  ): SkillDefinition[] {
    if (filePaths.length === 0) return [];

    const conditionalSkills = this.getConditionalSkills();
    if (conditionalSkills.length === 0) return [];

    const matching: SkillDefinition[] = [];

    for (const skill of conditionalSkills) {
      if (
        directoryVariantOf &&
        (!skill.directoryScope || skill.unqualifiedName !== directoryVariantOf)
      )
        continue;
      const key = conditionalSkillKey(skill);
      let ig = this.ignoreCache.get(key);
      if (!ig) {
        ig = ignore().add(skill.paths!);
        this.ignoreCache.set(key, ig);
      }

      const hasMatch = filePaths.some((fp) => {
        const normalized = fp.replace(/^\.?\//, '');
        if (
          directoryVariantOf &&
          !normalized.startsWith(`${skill.directoryScope}/`)
        )
          return false;
        return ig.ignores(normalized);
      });

      if (hasMatch) {
        matching.push(skill);
      }
    }

    return matching;
  }

  /**
   * Checks file paths against conditional skills and activates any that match.
   * Once activated, a conditional skill stays activated for the session.
   *
   * Call this from file operation tools (Read, Edit, Write, Glob) after
   * operating on files.
   *
   * @param filePaths Relative file paths (relative to workspace root).
   * @returns Names of newly activated conditional skills (empty if none).
   */
  activateConditionalSkillsForPaths(filePaths: string[]): string[] {
    const matches = this.getMatchingConditionalSkills(filePaths);
    const newlyActivated: string[] = [];

    for (const skill of matches) {
      const key = conditionalSkillKey(skill);
      if (!this.activatedConditionalSkillNames.has(key)) {
        this.activatedConditionalSkillNames.add(key);
        this.activatedAt.set(`main:${key}`, Date.now());
        newlyActivated.push(skill.name);
      }
    }

    return newlyActivated;
  }

  /**
   * Returns true if the skill should be visible given the current activation
   * state. Unconditional skills (no `paths`) are always visible; conditional
   * skills are visible only after their `paths` pattern has been matched.
   */
  isConditionallyVisible(skill: SkillDefinition): boolean {
    return (
      !skill.paths ||
      skill.paths.length === 0 ||
      this.activatedConditionalSkillNames.has(conditionalSkillKey(skill))
    );
  }

  /**
   * Returns all skills that should be visible to the model:
   * unconditional skills + conditionally-activated skills, minus those
   * blocked from model invocation (disable-model-invocation) or hidden by a
   * visibility override ('off' or 'user-invocable-only'). This is the single
   * source of truth for the model-facing skill listing, so the listing and its
   * resend bookkeeping operate on the same set.
   * Callers are treated as the main session by default. Subagent callers must
   * pass `isMainSession: false` so they do not inherit an SDK session filter.
   */
  getModelVisibleSkills(
    options: {
      isMainSession?: boolean;
      /** Match verification reminders without committing an activation to session history. */
      directoryChanges?: { name: string; paths: string[] };
    } = {},
  ): SkillDefinition[] {
    const isMainSession = options.isMainSession ?? true;
    const changes = options.directoryChanges;
    const matching =
      changes &&
      new Set(this.getMatchingConditionalSkills(changes.paths, changes.name));
    return this.getMergedSkills().filter((s) => {
      if (!this.canModelActivateSkill(s)) return false;
      if (isFindSkillsWithMandatoryFirstStepInstruction(s)) return false;
      if (!this.isConditionallyVisible(s) && !matching?.has(s)) return false;
      if (isMainSession && !this.isSkillAllowedForMainSession(s.name)) {
        return false;
      }
      return true;
    });
  }
}
