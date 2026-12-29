/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
  isAnyAutoMemPath,
} from '../memory/paths.js';
import type { PermissionDecision } from '../permissions/types.js';
import { parseSkillContent } from '../skills/skill-load.js';
import { SKILL_FILE_NAME } from '../skills/skill-paths.js';
import type { SkillConfig } from '../skills/types.js';
import {
  isSubpath,
  isSubpaths,
  realpathNearestExisting,
} from '../utils/paths.js';
import { globPatternLeavesRoots } from './glob-native.js';

// Same ceiling the skill curator applies to a managed SKILL.md
// (MAX_MANIFEST_BYTES in skills/skill-curator.ts): a real manifest is a
// small frontmatter plus body, so anything larger is not one.
const MAX_SKILL_MANIFEST_BYTES = 4 * 1024 * 1024;

/**
 * Synchronous sibling of the curator's readRegularFileNoFollow: O_NOFOLLOW
 * refuses a symlink atomically at open, closing the lstat-to-read race, and
 * the size bound is taken from an fstat on the descriptor actually read.
 * O_NONBLOCK keeps a FIFO from hanging the open; the fstat then rejects it
 * as non-regular. Both flags are absent on Windows, where they reduce to
 * plain O_RDONLY and the caller's lstat check is the symlink guard.
 * Resolved lazily so node:fs constants are not touched at import time.
 */
function readSkillManifest(manifest: string): string {
  const flags =
    (fs.constants.O_RDONLY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(manifest, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SKILL_MANIFEST_BYTES) {
      throw new Error(`Refusing unsafe skill manifest ${manifest}.`);
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, null);
      if (read === 0) break;
      offset += read;
    }
    // The file may have grown past the bound after the fstat; one extra
    // byte proves it, and a manifest that changed under us is not trusted.
    const extra = Buffer.alloc(1);
    if (fs.readSync(fd, extra, 0, 1, null) !== 0) {
      throw new Error(`Skill manifest grew while reading ${manifest}.`);
    }
    return buffer.toString('utf8', 0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Canonical roots of user skills that skill discovery has already validated
 * (a loaded SKILL.md with the required frontmatter). A user skill is commonly
 * a top-level symlink into a dotfiles repo, so canonicalizing only the parent
 * skills dir leaves its companion files outside every allowed root.
 *
 * Trust comes from the discovery cache, never from scanning the skills dirs
 * here: canonicalizing every top-level entry would let a planted
 * `evil -> ~/.aws` widen the roots (#8635). The SKILL.md re-check at the
 * canonical target keeps a stale cache entry from trusting a link that was
 * retargeted after discovery. A nested symlink inside the skill still
 * resolves outside this root and stays gated.
 */
export function getValidatedUserSkillRoots(
  config: Config,
  candidatePath?: string,
): string[] {
  let skills: SkillConfig[];
  let projectSkillNames: Set<string>;
  try {
    const skillManager = config.getSkillManager?.();
    skills = skillManager?.getCachedSkills?.('user') ?? [];
    // A same-named project skill shadows the user skill, so the user copy
    // cannot be invoked and must not contribute a trusted root either.
    projectSkillNames = new Set(
      (skillManager?.getCachedSkills?.('project') ?? []).map(
        (skill) => skill.name,
      ),
    );
  } catch {
    return [];
  }
  const roots = new Set<string>();
  for (const skill of skills) {
    if (skill.level !== 'user') continue;
    if (projectSkillNames.has(skill.name)) continue;
    if (config.isSkillEnabled && !config.isSkillEnabled(skill)) continue;
    const skillRoot = skill.skillRoot ?? path.dirname(skill.filePath);
    if (!skillRoot || !path.isAbsolute(skillRoot)) continue;
    const canonical = realpathNearestExisting(path.resolve(skillRoot));
    // When the caller only needs a decision for one candidate, containment
    // on the already-canonical root comes first: re-reading and re-parsing
    // every cached manifest for a path inside none of them is wasted work
    // that grows with the skill count. The candidate must already be
    // canonical, like the roots compared here. Callers that need the full
    // list (the ACP local-read roots) omit it and pay the re-check for
    // every skill.
    if (
      candidatePath !== undefined &&
      !isSubpaths([canonical], candidatePath)
    ) {
      continue;
    }
    try {
      // Re-validate the manifest itself, not just its presence: a link
      // retargeted after discovery to a directory that merely contains a
      // file named SKILL.md (or a symlinked manifest) must not inherit the
      // cached skill's trust. The parsed name must still be this skill.
      const manifest = path.join(canonical, SKILL_FILE_NAME);
      const manifestStat = fs.lstatSync(manifest);
      if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
      const parsed = parseSkillContent(readSkillManifest(manifest), manifest);
      if (parsed.name !== skill.name) continue;
    } catch {
      continue;
    }
    roots.add(canonical);
  }
  return [...roots];
}

function isSubpathCaseAware(parent: string, child: string): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? isSubpath(parent.toLowerCase(), child.toLowerCase())
    : isSubpath(parent, child);
}

function getManagedReadRoots(
  config: Config,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): string[] {
  const storage = config.storage;
  const projectDir = storage?.getProjectDir?.();
  const qwenDirCanonical = realpathNearestExisting(Storage.getGlobalQwenDir());
  const runtimeDirCanonical = realpathNearestExisting(
    Storage.getRuntimeBaseDir(),
  );
  const workspaceAnchors = (
    config.getWorkspaceContext?.()?.getDirectories?.() ?? []
  ).map((dir) => ({
    resolved: path.resolve(dir),
    canonical: realpathNearestExisting(path.resolve(dir)),
  }));

  // SYNC: AcpAgent.buildAcpLocalReadRoots still mirrors the pre-PR ReadFileTool
  // root group (no outputDirectory, no workspace-escape filter); the ACP mirror
  // is reconciled with these roots in #22937.
  const rawRoots = [
    storage?.getProjectTempDir?.(),
    config.getExecutionEnvironment?.()?.outputDirectory,
    projectDir ? path.join(projectDir, 'subagents') : undefined,
    ...(storage?.getUserSkillsDirs?.() ?? []),
    Storage.getUserExtensionsDir(),
    Storage.getUserWorkflowsDir(),
    storage?.getWorkflowRunsDir?.(),
    ...(options.includeCrossProjectReadRoots
      ? [Storage.getGlobalTempDir(), config.getPlansDir?.()]
      : []),
  ];

  const safeRoots: string[] = [];
  for (const root of rawRoots) {
    if (!root) continue;
    const resolved = path.resolve(root);
    const canonical = realpathNearestExisting(resolved);
    const isOperatorOwned =
      isSubpathCaseAware(qwenDirCanonical, canonical) ||
      isSubpathCaseAware(runtimeDirCanonical, canonical);
    const escapesWorkspace =
      !isOperatorOwned &&
      workspaceAnchors.some(
        (anchor) =>
          (isSubpathCaseAware(anchor.resolved, resolved) ||
            isSubpathCaseAware(anchor.canonical, resolved)) &&
          !isSubpathCaseAware(anchor.canonical, canonical),
      );
    if (!escapesWorkspace) {
      safeRoots.push(canonical);
    }
  }
  return safeRoots;
}

export function isAllowedManagedReadPath(
  config: Config,
  requestedPath: string,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): boolean {
  const filePath = realpathNearestExisting(path.resolve(requestedPath));
  const workspaceContext = config.getWorkspaceContext?.();
  if (workspaceContext?.isPathWithinWorkspace?.(filePath)) {
    return true;
  }
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  if (isSubpaths(getManagedReadRoots(config, options), filePath)) {
    return true;
  }
  // Consulted after the cheap roots: validating skill roots costs a
  // realpath plus a manifest re-parse per cached user skill, so reads
  // already covered above must not pay for it. These roots are canonical
  // and discovery-validated, so they bypass the workspace-escape filter
  // in getManagedReadRoots, which guards roots derived from paths alone.
  if (isSubpaths(getValidatedUserSkillRoots(config, filePath), filePath)) {
    return true;
  }
  return (
    // Asymmetric on purpose: filePath is canonicalized, the memory roots stay
    // lexical. In local-memory mode that root sits under a repo-tracked
    // `.qwen/`, so canonicalizing it would let a checked-in `.qwen -> /outside`
    // relocate the allowed root (see getAutoMemoryTrustedAnchor).
    Boolean(targetDir) &&
    isAnyAutoMemPath(filePath, targetDir, config.getProjectMemoryOwner?.())
  );
}

export function getSearchDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  return isAllowedManagedReadPath(config, requestedPath) ? 'allow' : 'ask';
}

export function getFileReadDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  return isAllowedManagedReadPath(config, requestedPath, {
    includeCrossProjectReadRoots: true,
  })
    ? 'allow'
    : 'ask';
}

export function pathlessGlobLeavesManagedRoots(
  config: Config,
  pattern: string,
): boolean {
  const baseDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const baseDirs = [
    baseDir,
    ...(config.getWorkspaceContext?.()?.getDirectories?.() ?? []),
  ]
    .filter((dir): dir is string => Boolean(dir))
    .map((dir) => path.resolve(dir));
  return globPatternLeavesRoots(pattern, baseDirs, (target) =>
    isAllowedManagedReadPath(config, target),
  );
}

export function resolveAuthorizedGlobSearchDir(
  config: Config,
  candidatePath: string,
): string | undefined {
  const resolved = path.resolve(candidatePath);
  const canonical = realpathNearestExisting(resolved);
  const wsDirs = (config.getWorkspaceContext?.()?.getDirectories?.() ?? []).map(
    (d) => realpathNearestExisting(path.resolve(d)),
  );
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const owner = config.getProjectMemoryOwner?.();
  const memRoots =
    targetDir && isAnyAutoMemPath(canonical, targetDir, owner)
      ? [getAutoMemoryRoot(targetDir, owner), getUserAutoMemoryRoot()]
      : [];
  const authRoot =
    wsDirs.find((d) => isSubpathCaseAware(d, canonical)) ??
    getManagedReadRoots(config).find((r) => isSubpathCaseAware(r, canonical)) ??
    getValidatedUserSkillRoots(config, canonical).find((r) =>
      isSubpathCaseAware(r, canonical),
    ) ??
    memRoots.find((r) => isSubpathCaseAware(r, canonical));
  if (!authRoot) return undefined;

  let dir = resolved;
  while (isSubpathCaseAware(authRoot, realpathNearestExisting(dir))) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // Climb toward authRoot when leaf does not exist yet.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return authRoot;
}
