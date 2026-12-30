/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DesktopProjectRequest } from '@qwen-code/acp-bridge/bridgeTypes';
import { MAX_WORKSPACE_PATH_LENGTH } from '@qwen-code/acp-bridge/workspacePaths';
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse } from 'node:path';
import {
  normalizeWorkspaceDisplayName,
  WorkspaceDisplayNameValidationError,
} from './workspace-registration-store.js';

export class DesktopProjectProposalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DesktopProjectProposalError';
  }
}

export function previewDesktopProject(input: unknown): {
  readonly request: Readonly<DesktopProjectRequest>;
  prepare(): void;
  assertUnchanged(): void;
  cleanupCreatedDirectory(): 'not_created' | 'removed' | 'remains';
} {
  if (!input || typeof input !== 'object') {
    throw new Error('Expected a project kind and path.');
  }
  const {
    kind,
    path: requested,
    name: requestedName,
  } = input as Record<string, unknown>;
  // Strip trailing separators so an existing `/home/user/Reading List/`
  // resolves; a separator-only path becomes empty and `!path` rejects it. On
  // POSIX a trailing backslash is part of the folder name, not a separator.
  const trailingSeparators =
    process.platform === 'win32' ? /[/\\]+$/u : /\/+$/u;
  const path =
    typeof requested === 'string'
      ? requested.replace(trailingSeparators, '')
      : requested;
  if (
    (kind !== 'empty' && kind !== 'existing') ||
    typeof path !== 'string' ||
    !path ||
    path.length > MAX_WORKSPACE_PATH_LENGTH ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)
  ) {
    throw new Error('Expected a project kind and a local path.');
  }
  let name: string | undefined;
  if (requestedName !== undefined) {
    try {
      name = normalizeWorkspaceDisplayName(requestedName);
    } catch (error) {
      if (error instanceof WorkspaceDisplayNameValidationError) {
        throw new Error(error.message);
      }
      throw error;
    }
    if (name === undefined) {
      throw new Error('Choose a valid project display name.');
    }
  }
  const bareName = !path.includes('/') && !path.includes('\\');
  const target = kind === 'empty' && bareName ? join(homedir(), path) : path;
  if (
    !isAbsolute(target) ||
    target.startsWith('\\\\') ||
    (process.platform === 'win32' && /^[/\\]/u.test(target)) ||
    parse(target).root === target ||
    /(^|[/\\])\.{1,2}([/\\]|$)/u.test(path)
  ) {
    throw new Error('Use an absolute local folder path or a new project name.');
  }
  const existing = kind === 'existing' ? target : dirname(target);
  let canonical: string;
  let identity: ReturnType<typeof statSync>;
  try {
    canonical = realpathSync.native(existing);
    identity = statSync(canonical);
    if (!identity.isDirectory()) throw new Error();
  } catch {
    throw new Error('The folder or its parent must be an existing directory.');
  }
  const leaf = basename(target);
  if (
    kind === 'empty' &&
    (/[<>:"|?*\\]/u.test(leaf) ||
      /[. ]$/u.test(leaf) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(leaf))
  ) {
    throw new Error('Choose a valid new project folder name.');
  }
  const cwd = kind === 'existing' ? canonical : join(canonical, leaf);
  if (
    cwd.length > MAX_WORKSPACE_PATH_LENGTH ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cwd)
  ) {
    throw new Error('The resolved folder path cannot be displayed safely.');
  }
  if (kind === 'empty' && lstatSync(cwd, { throwIfNoEntry: false })) {
    throw new Error('The new project folder already exists.');
  }
  let projectIdentity = kind === 'existing' ? identity : undefined;
  let createdDirectory = false;
  const assertIdentity = (folder: string, expected: typeof identity) => {
    const current = lstatSync(folder, { throwIfNoEntry: false });
    if (
      !current?.isDirectory() ||
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
      realpathSync.native(folder) !== folder
    ) {
      throw new DesktopProjectProposalError(
        'The folder changed after the preview. Try again.',
      );
    }
  };
  const request: DesktopProjectRequest =
    name !== undefined ? { kind, path: cwd, name } : { kind, path: cwd };
  return {
    request: Object.freeze(request),
    prepare() {
      assertIdentity(canonical, identity);
      if (kind === 'empty') {
        mkdirSync(cwd);
        createdDirectory = true;
        projectIdentity = lstatSync(cwd);
      }
    },
    assertUnchanged() {
      assertIdentity(canonical, identity);
      if (!projectIdentity) {
        throw new DesktopProjectProposalError(
          'The project folder is not ready.',
        );
      }
      assertIdentity(cwd, projectIdentity);
    },
    cleanupCreatedDirectory() {
      if (kind !== 'empty' || !createdDirectory) return 'not_created';
      // Created but never identified: it cannot be verified as ours, so it is
      // preserved and reported as remaining rather than denied.
      if (!projectIdentity) return 'remains';
      try {
        assertIdentity(canonical, identity);
        assertIdentity(cwd, projectIdentity);
        rmdirSync(cwd);
        createdDirectory = false;
        projectIdentity = undefined;
        return 'removed';
      } catch {
        return 'remains';
      }
    },
  };
}
