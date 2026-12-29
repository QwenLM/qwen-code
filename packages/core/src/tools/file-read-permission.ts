/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { getMemoryBaseDir, isAnyAutoMemPath } from '../memory/paths.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  isSubpath,
  isSubpaths,
  realpathNearestExisting,
} from '../utils/paths.js';

function isNetworkPathSpelling(filePath: string): boolean {
  // Windows UNC paths (\\server\share, \\?\UNC\..., NT \??\UNC\..., or
  // //server/share on win32) and POSIX /net automount paths.
  if (
    /^\\\\/.test(filePath) ||
    /^\\\?\?\\UNC\\/i.test(filePath) ||
    /^\/net(?:\/|$)/.test(filePath)
  ) {
    return true;
  }
  return process.platform === 'win32' && /^\/\//.test(filePath);
}

function followFirstLocalSymlink(absPath: string): string | null {
  const { root } = path.parse(absPath);
  const segments = absPath
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean);
  let prefix = root;
  for (let i = 0; i < segments.length; i++) {
    prefix = path.join(prefix, segments[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(prefix);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = fs.readlinkSync(prefix);
      } catch {
        return null;
      }
      if (isNetworkPathSpelling(target)) {
        return target;
      }
      const base = path.isAbsolute(target)
        ? target
        : path.resolve(path.dirname(prefix), target);
      const rest = segments.slice(i + 1);
      return rest.length > 0 ? path.join(base, ...rest) : base;
    }
  }
  return null;
}

export function isNetworkReadPath(filePath: string): boolean {
  // Check raw spelling before resolving so leading UNC slashes cannot collapse
  // and Windows never probes a UNC target via stat/realpath.
  if (isNetworkPathSpelling(filePath)) {
    return true;
  }
  let current = path.resolve(filePath);
  for (let hop = 0; hop < 40; hop++) {
    if (isNetworkPathSpelling(current)) {
      return true;
    }
    const next = followFirstLocalSymlink(current);
    if (next === null) {
      return false;
    }
    if (isNetworkPathSpelling(next)) {
      return true;
    }
    current = path.resolve(next);
  }
  return false;
}

// Searching or listing a directory grants access to more than a single file.
// The memory base defaults to QWEN_HOME, which also contains credentials.
export function getSearchDefaultPermission(
  config: Config,
  requestedPath: string,
  additionalRoots: string[] = [],
): PermissionDecision {
  const filePath = realpathNearestExisting(path.resolve(requestedPath));
  if (
    config.getWorkspaceContext().isPathWithinWorkspace(filePath) ||
    isSubpaths(additionalRoots.map(realpathNearestExisting), filePath) ||
    (isSubpath(getMemoryBaseDir(), filePath) &&
      isAnyAutoMemPath(
        filePath,
        config.getTargetDir(),
        config.getProjectMemoryOwner?.(),
      ))
  ) {
    return 'allow';
  }
  return 'ask';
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

  if (
    workspaceContext.isPathWithinWorkspace(filePath) ||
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
  return 'ask';
}
