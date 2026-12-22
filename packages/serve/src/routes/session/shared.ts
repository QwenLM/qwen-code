/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConversationRuntimeOwnershipError } from '../../conversations/conversation-runtime-errors.js';
import type { Response } from 'express';
import { SessionNotFoundError } from '../../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../../workspace-registry.js';

// `HEAD` is the most prominent ref name git rejects as a branch name.
// The surrounding predicate covers the remaining reserved forms (`@`, `-`,
// `..`, `.lock` suffixes, etc.). Compared case-insensitively because ref
// storage is case-folding on macOS/Windows.
const GIT_RESERVED_BRANCH = 'HEAD';

// Byte-length caps for branch names. git creates loose refs as files under
// `.git/refs/heads/`, so each `/`-separated component is bounded by the
// filesystem's per-component name limit (255 bytes on Linux/macOS, minus the
// `.lock` suffix git appends while writing). A component over that limit fails
// inside `git checkout -b` with a raw error that embeds the absolute workspace
// path; rejecting here keeps every bad name a clean 400. Unicode is allowed, so
// count UTF-8 bytes, not code points. Mirrors validateBranchName in
// GitModePopover.tsx; keep the two in sync.
const MAX_BRANCH_NAME_BYTES = 1000;
const MAX_BRANCH_COMPONENT_BYTES = 200;

// Mirrors validateBranchName in GitModePopover.tsx; keep the two in sync.
export function isValidGitBranchName(name: string): boolean {
  return !(
    /[^\p{L}\p{N}._/-]/u.test(name) ||
    name.includes('..') ||
    name.includes('//') ||
    name.startsWith('.') ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.git') ||
    name.includes('@{') ||
    name.split('/').some((c) => c.startsWith('.') || c.endsWith('.lock')) ||
    name.toUpperCase() === GIT_RESERVED_BRANCH ||
    Buffer.byteLength(name, 'utf8') > MAX_BRANCH_NAME_BYTES ||
    name
      .split('/')
      .some((c) => Buffer.byteLength(c, 'utf8') > MAX_BRANCH_COMPONENT_BYTES)
  );
}

/**
 * Bridge errors can cross module or process boundaries, where `instanceof`
 * alone is not reliable; the typed name and code survive that boundary.
 */
export function isSessionNotFoundError(error: unknown): boolean {
  if (error instanceof SessionNotFoundError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'SessionNotFoundError') return true;
  const code = (error as Error & { code?: unknown }).code;
  return code === 'session_not_found' || code === 'session_closing';
}

export function sendConversationRuntimeError(
  res: Response,
  error: unknown,
): boolean {
  if (!(error instanceof ConversationRuntimeOwnershipError)) return false;
  res.status(error.status).json({
    error: error.message,
    code: error.code,
    retryable: error.retryable,
  });
  return true;
}

export type CaptureRuntimeGenerationAssertion = (
  runtime: WorkspaceRuntime,
) => (() => void) | undefined;

export type ResolveRuntimeForSessionRestore = (
  body: Record<string, unknown>,
  res: Response,
  route: string,
  sessionId: string,
  options?: { forMove?: boolean },
) => Promise<{ runtime: WorkspaceRuntime; workspaceCwd: string } | undefined>;

export type RunOwnerRuntimeActivity = <T>(
  runtime: WorkspaceRuntime,
  operation: () => Promise<T>,
) => Promise<T>;
