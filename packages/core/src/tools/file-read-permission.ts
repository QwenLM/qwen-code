/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { isAnyAutoMemPath } from '../memory/paths.js';
import type { PermissionDecision } from '../permissions/types.js';
import { parseSkillContent } from '../skills/skill-load.js';
import { SKILL_FILE_NAME } from '../skills/skill-paths.js';
import type { SkillConfig } from '../skills/types.js';
import { isSubpaths, realpathNearestExisting } from '../utils/paths.js';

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

export function getFileReadDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  // Every allowed root below is agent-writable, so a lexical check classifies
  // a planted `link -> ~/.aws/credentials` by where it sits and grants 'allow'
  // with no prompt. Keep the leading path.resolve: it collapses `..` before any
  // link is followed, matching how the read tools resolve before opening, so
  // the decision and the open agree on which bytes are meant.
  const filePath = realpathNearestExisting(path.resolve(requestedPath));
  const workspaceContext = config.getWorkspaceContext();

  // SYNC: Keep these base roots and the auto-memory check below aligned with
  // AcpAgent.buildAcpLocalReadRoots' mirrored ReadFileTool group. ACP may
  // append fallback-only roots after that group.
  //
  // Roots are canonicalized too: resolving only the candidate would cost an
  // extra prompt whenever a root sits behind a symlink (macOS /var). Safe here
  // because these roots are anchored in the user's home / runtime dir, never
  // derived from repo-tracked contents.
  const allowedRoots = [
    config.storage.getProjectTempDir(),
    // Background subagent transcripts live under <projectDir>/subagents/ and
    // are advertised to the model as polling targets via read_file.
    path.join(config.storage.getProjectDir(), 'subagents'),
    Storage.getGlobalTempDir(),
    ...config.storage.getUserSkillsDirs(),
    Storage.getUserExtensionsDir(),
    // Approved plans are persisted here (default ~/.qwen/plans, outside
    // the workspace) and after approval nothing re-injects the plan text,
    // so the saved file is the model's only recovery route — reading it
    // back must not stall on a confirmation prompt. The dir holds only
    // session plan files, never credentials or settings.
    config.getPlansDir(),
    // User-scope saved workflows are also named in resume instructions.
    Storage.getUserWorkflowsDir(),
    // Workflow run artifacts: the resume journal the model is told to read before
    // diagnosing a result, the terminal snapshots, and the persisted copy of
    // a script the model wrote itself. Nothing else is written there, and
    // run-artifact paths are named in workflow results and notifications.
    config.storage.getWorkflowRunsDir(),
  ].map(realpathNearestExisting);

  if (workspaceContext.isPathWithinWorkspace(filePath)) {
    return 'allow';
  }

  if (
    isSubpaths(allowedRoots, filePath) ||
    // isAnyAutoMemPath narrows to the managed auto-memory roots
    // (per-project + user-level under ~/.qwen/memories/) — never the
    // broad getMemoryBaseDir() — to avoid exposing sensitive ~/.qwen
    // files such as settings.json or OAuth credentials.
    //
    // Asymmetric with allowedRoots on purpose: the candidate is canonicalized
    // but the memory roots stay lexical. In local-memory mode that root sits
    // under a repo-tracked `.qwen/`, so canonicalizing it would let a checked-in
    // `.qwen -> /outside` relocate the allowed root — see
    // getAutoMemoryTrustedAnchor. Candidate-only is fail-closed and still
    // refuses a link planted inside the root.
    isAnyAutoMemPath(
      filePath,
      config.getTargetDir(),
      config.getProjectMemoryOwner?.(),
    )
  ) {
    return 'allow';
  }

  // Consulted last: validating skill roots costs a realpath plus a manifest
  // re-parse per cached user skill, so in-workspace and cheap-root reads
  // must not pay for it. The roots are already canonical, so they are
  // compared directly instead of joining the canonicalized list above.
  if (isSubpaths(getValidatedUserSkillRoots(config, filePath), filePath)) {
    return 'allow';
  }
  return 'ask';
}
