/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';

const COMMAND_NAME_RE = /^[a-zA-Z0-9:_-]+$/;
const DIRECTORY_COMMAND_RE =
  /^(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+:[a-zA-Z0-9:_-]+$/;

/** Check the catalog before consuming what could be ordinary command arguments. */
export function getSlashCommandCandidate(
  text: string,
  isDirectorySkill?: (name: string) => boolean,
): string | undefined {
  const trimmed = text.trimStart();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('//')
  )
    return undefined;
  const qualified =
    trimmed.includes(':') &&
    /^\/([^\s/:][^/:\r\n]*(?:\/[^/:\r\n]+)*:[^\s/]+)(?=\s|$)/u.exec(
      trimmed,
    )?.[1];
  if (qualified) return resolveSlashCommandName(qualified, isDirectorySkill);
  const first = firstSlashToken(trimmed);
  return first && !first.includes('/') ? first : undefined;
}

/** Resolve an already parsed name against the catalog or the actual dispatch. */
export function resolveSlashCommandName(
  candidate: string,
  isDirectorySkill?: (name: string) => boolean,
): string {
  // "/web admin:deploy" and "/review status:ok" are lexically ambiguous.
  const first = candidate.split(/\s+/, 1)[0];
  return first.includes('/') ||
    (candidate.includes(' ') && isDirectorySkill?.(candidate))
    ? candidate
    : first;
}

function isDirectoryCommand(token: string): boolean {
  // A pasted source location such as /src/app.ts:42:8 belongs in the prompt.
  // A registered command with that spelling still wins during catalog lookup.
  return DIRECTORY_COMMAND_RE.test(token) && !/:\d+$/.test(token);
}

export interface SlashCommandStyleOptions {
  /** Whether the current command catalog resolves this input. */
  isKnownCommand?: boolean;
  /**
   * Whether command discovery has settled. While it is still loading, an
   * existing single-segment root path remains ambiguous and is conservatively
   * treated as a command candidate.
   */
  commandCatalogReady?: boolean;
}

function firstSlashToken(text: string): string {
  return text.slice(1).split(/\s+/, 1)[0] ?? '';
}

/**
 * Returns whether slash-prefixed text starts with a filesystem path.
 * Registered commands take precedence over this lexical check; callers that
 * have a command catalog must pass that result to
 * `isSlashCommandStyleUserPromptText`.
 */
export function isPathLikeCommandStyleText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) {
    return false;
  }

  const firstToken = firstSlashToken(trimmed);
  if (!firstToken) {
    return false;
  }

  if (firstToken.includes('/') && !isDirectoryCommand(firstToken)) {
    return true;
  }

  return existsSync(`/${firstToken}`);
}

/**
 * Classifies slash-prefixed user text for routing and queue admission.
 *
 * Known commands win over paths. A nested token may be a directory-qualified
 * Skill. Keep non-ASCII candidates until the catalog has had a chance to match.
 */
export function isSlashCommandStyleUserPromptText(
  text: string,
  options: SlashCommandStyleOptions = {},
): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) {
    return false;
  }

  if (options.isKnownCommand) {
    return true;
  }

  if (trimmed.startsWith('//') || trimmed.startsWith('/*')) {
    return false;
  }

  const firstToken = firstSlashToken(trimmed);
  if (options.commandCatalogReady === false) {
    if (firstToken.includes('/') && /:\d+$/.test(firstToken)) return false;
    return !firstToken || getSlashCommandCandidate(trimmed) !== undefined;
  }

  if (!firstToken) return true;
  const plausible = firstToken.includes('/')
    ? isDirectoryCommand(firstToken)
    : COMMAND_NAME_RE.test(firstToken);
  return plausible && !existsSync(`/${firstToken}`);
}

/**
 * Returns whether text uses a local-command prefix. Question-mark commands do
 * not overlap with filesystem paths, while slash commands use the path-aware
 * classifier above.
 */
export function isCommandStyleUserPromptText(
  text: string,
  options: SlashCommandStyleOptions = {},
): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith('?') ||
    isSlashCommandStyleUserPromptText(trimmed, options)
  );
}
