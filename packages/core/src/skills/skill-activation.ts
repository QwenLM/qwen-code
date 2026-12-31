/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Path-based skill activation (turn-level lazy offering).
//
// Skills with a `paths:` frontmatter are "conditional": they stay out of the
// SkillTool listing until a tool call touches a file matching one of their
// glob patterns. This keeps the model's tool description small in large
// monorepos where most skills are irrelevant to the current task.
//
// Mirrors the design of ConditionalRulesRegistry in config/rulesDiscovery.ts
// but returns skill names (not content), because the activation affects which
// skills are advertised in SkillTool's description rather than injecting text.

import * as path from 'node:path';
import picomatch from 'picomatch';
import type { SkillConfig } from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { resolveSymlinkAwareRelativePaths } from '../utils/projectPath.js';

// Re-export so existing consumers (skill-activation.test.ts) keep
// working through the old import path. The canonical home is now
// `utils/projectPath.ts` so `ConditionalRulesRegistry` can share the
// same Windows-cross-drive guard without inverting the dependency
// direction (utils → skills would be wrong).
export { resolveProjectRelativePath } from '../utils/projectPath.js';

const debugLogger = createDebugLogger('SKILL_ACTIVATION');

interface CompiledSkill {
  readonly skill: SkillConfig;
  readonly matchers: picomatch.Matcher[];
}

/**
 * Splits a skill list into unconditional skills (no `paths:`) and conditional
 * skills (with non-empty `paths:`). Unconditional skills are always offered to
 * the model; conditional skills only appear after activation.
 */
export function splitConditionalSkills(skills: readonly SkillConfig[]): {
  unconditional: SkillConfig[];
  conditional: SkillConfig[];
} {
  const unconditional: SkillConfig[] = [];
  const conditional: SkillConfig[] = [];
  for (const skill of skills) {
    if (skill.paths && skill.paths.length > 0) {
      conditional.push(skill);
    } else {
      unconditional.push(skill);
    }
  }
  return { unconditional, conditional };
}

/**
 * Tracks which conditional skills have been activated during the session by
 * matching tool-invocation file paths against each skill's `paths` globs.
 *
 * Once activated, a skill stays active for the rest of the registry's
 * lifetime. A new registry is constructed on every `refreshCache()` so that
 * edits to skill files (adding/removing `paths`) take effect; prior
 * activations do not carry over across rebuilds (same as
 * ConditionalRulesRegistry).
 */
/**
 * Optional callback invoked by the registry when picomatch rejects a
 * `paths:` entry. SkillManager wires this into its `parseErrors` map
 * so the failure is surfaced via `getParseErrors()` (and the `/skills`
 * UI) instead of only landing in debug logs.
 */
export type InvalidPatternHandler = (
  skill: SkillConfig,
  pattern: string,
  error: Error,
) => void;

export class SkillActivationRegistry {
  private readonly compiled: CompiledSkill[];
  private readonly activated = new Set<string>();
  private readonly projectRoot: string;
  private readonly additionalMatchRoots: readonly string[];

  constructor(
    conditionalSkills: readonly SkillConfig[],
    projectRoot: string,
    onInvalidPattern?: InvalidPatternHandler,
    initiallyActivated?: ReadonlySet<string>,
    additionalMatchRoots: readonly string[] = [],
  ) {
    this.projectRoot = projectRoot;
    const seenRoots = new Set<string>([path.resolve(projectRoot)]);
    const extraRoots: string[] = [];
    for (const root of additionalMatchRoots) {
      const normalized = path.resolve(root);
      if (seenRoots.has(normalized)) continue;
      seenRoots.add(normalized);
      extraRoots.push(root);
    }
    this.additionalMatchRoots = extraRoots;
    this.compiled = conditionalSkills.map((skill) => {
      const matchers: picomatch.Matcher[] = [];
      for (const p of skill.paths ?? []) {
        try {
          // dot: true so broad globs like `**/*.js` activate on
          // dotfiles too (`.eslintrc.js`, `.env`, `.github/foo.yml`).
          // Skill activation asks "did the model touch a file matching
          // this glob" — the gitignore-style "skip hidden" exclusion
          // makes sense for filesystem walks, not for activation.
          matchers.push(picomatch(p, { dot: true }));
        } catch (e) {
          // picomatch can throw on pathological inputs (oversize patterns,
          // broken extglob nesting). Drop the offending pattern but keep
          // the rest of the skill — better than letting the error bubble
          // up to refreshCache and abort skill loading entirely (this
          // site is outside the levels-level Promise.allSettled boundary).
          //
          // Surface to the caller (SkillManager) so the failure shows up
          // in `getParseErrors()` / the `/skills` UI instead of
          // disappearing into a debug-level log line that the typical
          // skill author never sees.
          const err = e instanceof Error ? e : new Error(String(e));
          debugLogger.warn(
            `Skill "${skill.name}" has invalid glob "${p}", skipping pattern: ${err.message}`,
          );
          onInvalidPattern?.(skill, p, err);
        }
      }
      return { skill, matchers };
    });
    if (initiallyActivated && initiallyActivated.size > 0) {
      for (const { skill } of this.compiled) {
        if (initiallyActivated.has(skill.name)) {
          this.activated.add(skill.name);
        }
      }
    }
  }

  /**
   * Activate any conditional skills whose `paths` globs match `filePath`.
   * Returns the names of skills newly activated by this call (empty when
   * either no skill matched, or every match was already active).
   *
   * Handles symlinked paths by checking both the original path and the
   * realpath-resolved path, so skills work correctly in git worktrees and
   * monorepos with symlinked directories.
   */
  async matchAndConsume(filePath: string): Promise<string[]> {
    if (this.compiled.length === 0) return [];

    // Resolve relative paths against the session working root (`projectRoot`),
    // matching how tools resolve them, before computing relative paths against
    // any additional workspace match roots.
    const absoluteFilePath = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(this.projectRoot, filePath);

    const sessionRelativePaths = await resolveSymlinkAwareRelativePaths(
      absoluteFilePath,
      this.projectRoot,
    );
    let projectRelativePaths = sessionRelativePaths;
    if (this.additionalMatchRoots.length > 0) {
      const seenRelPaths = new Set<string>(sessionRelativePaths);
      const extraRelPaths: string[] = [];
      for (const root of this.additionalMatchRoots) {
        const candidates = await resolveSymlinkAwareRelativePaths(
          absoluteFilePath,
          root,
        );
        for (const rel of candidates) {
          if (!seenRelPaths.has(rel)) {
            seenRelPaths.add(rel);
            extraRelPaths.push(rel);
          }
        }
      }
      if (extraRelPaths.length > 0) {
        projectRelativePaths = [...sessionRelativePaths, ...extraRelPaths];
      }
    }
    if (projectRelativePaths.length === 0) {
      debugLogger.debug(
        `Skipping ${filePath}: outside project root or cross-drive`,
      );
      return [];
    }

    const newlyActivated: string[] = [];
    for (const { skill, matchers } of this.compiled) {
      if (this.activated.has(skill.name)) continue;
      // Only project-level skills were discovered from the workspace anchor;
      // user, extension, and bundled skills stay scoped to the session root.
      const candidates =
        skill.level === 'project' ? projectRelativePaths : sessionRelativePaths;
      if (candidates.length === 0) continue;
      if (candidates.some((relPath) => matchers.some((m) => m(relPath)))) {
        this.activated.add(skill.name);
        newlyActivated.push(skill.name);
        debugLogger.info(
          `Activated skill "${skill.name}" via path "${candidates.join(' or ')}"`,
        );
      }
    }
    return newlyActivated;
  }

  isActivated(name: string): boolean {
    return this.activated.has(name);
  }

  getActivatedNames(): ReadonlySet<string> {
    return this.activated;
  }

  get totalCount(): number {
    return this.compiled.length;
  }

  get activatedCount(): number {
    return this.activated.size;
  }
}
