/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { SkillDefinition } from '@qwen-code/resource';
import type { Config } from '../config/config.js';
import { SKILL_TOOL_NAME } from '../tools/tool-names.js';
import { getAutomaticGitStatus } from '../utils/gitStatus.js';
import { findGitRootAsync } from '../utils/gitUtils.js';
import { isSubpath } from '../utils/paths.js';
import {
  canonicalizeWorktreePath,
  resolveWorktreeResourcePath,
} from '../services/worktree/pathIdentity.js';
import { discoverAndRegisterDynamicSkills } from './dynamicSkillDiscovery.js';
import { normalizeSkillMetadataText } from './skill-presentation.js';

export function isRecursiveSkillVariant(
  skill: SkillDefinition,
  spawnedBySkill?: string,
): boolean {
  return Boolean(
    spawnedBySkill &&
      skill.directoryScope &&
      skill.context === 'fork' &&
      skill.unqualifiedName === spawnedBySkill,
  );
}

export function directorySkillVariants(
  skills: SkillDefinition[],
  name: string,
  spawnedBySkill?: string,
): SkillDefinition[] {
  return skills.filter(
    (skill) =>
      skill.directoryScope &&
      skill.unqualifiedName === name &&
      !isRecursiveSkillVariant(skill, spawnedBySkill),
  );
}

/** Verification skills also inspect changed subtrees before suggesting variants. */
async function discoverChangedSkillDirectories(
  config: Config,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  if (!config.isTrustedFolder?.() || !config.isAgentSourceAllowed('project')) {
    return;
  }
  const cwd = config.getTargetDir();
  const root = await findGitRootAsync(cwd, { signal });
  signal?.throwIfAborted();
  if (!root) return;
  // findGitRootAsync canonicalizes symlinks. Compare in that coordinate
  // system and use the session path for JIT discovery and worktree mapping.
  const physicalCwd = await canonicalizeWorktreePath(cwd);
  // Include files in new directories. Porcelain paths remain relative to
  // the repository root even with a narrower scope.
  const status = await getAutomaticGitStatus(
    cwd,
    ['--porcelain', '-z', '--untracked-files=all', '--', '.'],
    'skill-scoped-reminder',
    signal,
  );
  if (status.skipped || status.code !== 0) return;

  const entries = status.stdout.split('\0');
  const filesByDirectory = new Map<string, string>();
  const changedPaths: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    const paths = [entry.slice(3)];
    if (/[RC]/.test(entry.slice(0, 2))) paths.push(entries[++index] ?? '');
    for (const relativePath of paths) {
      if (!relativePath) continue;
      const physicalFile = path.resolve(root, relativePath);
      if (!isSubpath(physicalCwd, physicalFile) || physicalFile === physicalCwd)
        continue;
      const relative = path.relative(physicalCwd, physicalFile);
      const filePath = path.resolve(cwd, relative);
      const directory = path.dirname(filePath);
      if (filesByDirectory.size >= 100 && !filesByDirectory.has(directory))
        continue;
      // Discovery needs only one file per directory. A paths glob can match any of them.
      filesByDirectory.set(directory, filePath);
      changedPaths.push(relative.split(path.sep).join('/'));
    }
  }
  if (filesByDirectory.size === 0) return;
  const worktree = config.getWorktreeSettings();
  const changed = await discoverAndRegisterDynamicSkills({
    accessedPaths: [...filesByDirectory.values()].map((file) =>
      resolveWorktreeResourcePath(file, worktree),
    ),
    cwd: resolveWorktreeResourcePath(cwd, worktree),
    loadFromAgentsDirectory: config.shouldLoadSkillsFromAgentsDirectory(),
    skillManager: config.getSkillManager(),
    signal,
  });
  signal?.throwIfAborted();
  if (changed) config.notifySkillsChanged();
  return changedPaths;
}

export async function buildScopedSkillReminder(
  config: Config,
  skill: SkillDefinition,
  options: {
    toolNames: readonly string[];
    isMainSession: boolean;
    spawnedBySkill?: string;
    /** A structured reminder attachment supplies its own wrapper. */
    asAttachment?: boolean;
    signal?: AbortSignal;
  },
): Promise<string | undefined> {
  if (
    skill.unqualifiedName != null ||
    skill.directoryScope ||
    !options.toolNames.includes(SKILL_TOOL_NAME)
  )
    return undefined;
  let changedPaths: string[] | undefined;
  if (skill.name === 'verify' || skill.name === 'code-review') {
    try {
      changedPaths = await discoverChangedSkillDirectories(
        config,
        options.signal,
      );
    } catch {
      options.signal?.throwIfAborted();
      // Discovery is supplementary; an unavailable Git repository must not
      // prevent the requested skill from running.
    }
  }
  const variants = directorySkillVariants(
    config.getSkillManager().getModelVisibleSkills({
      isMainSession: options.isMainSession,
      ...(changedPaths && {
        directoryChanges: { name: skill.name, paths: changedPaths },
      }),
    }),
    skill.name,
    options.spawnedBySkill,
  );
  if (variants.length === 0) return undefined;
  const body = [
    `Directory-scoped variants of the "${normalizeSkillMetadataText(skill.name)}" skill exist in this repo:`,
    ...variants.map(
      (variant) =>
        `- \`${normalizeSkillMetadataText(variant.name)}\` — for files under ${normalizeSkillMetadataText(variant.directoryScope ?? '')}/`,
    ),
    `The bare name always resolves to this unscoped skill; the variants are reachable only by their exact qualified names. If the files you are working on are under a variant's directory, invoke that variant now with the ${SKILL_TOOL_NAME} tool and follow it instead — it carries that subtree's own instructions. If your changes span more than one variant's directory, run each matching variant.`,
  ].join('\n');
  return options.asAttachment ? body : `<system-reminder>\n${body}\n</system-reminder>`;
}
