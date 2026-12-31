/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_PR_URL_MAX_LENGTH,
  canonicalDependencyBindingUrl,
  canonicalSessionPrUrl,
  isSessionPrRole,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SESSION_TITLE_MAX_LENGTH } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { InvalidSessionMetadataError } from '../bridgeErrors.js';
import type {
  SessionMetadataUpdate,
  SessionPrInfo,
  SessionPrUnbindTarget,
} from '../bridgeTypes.js';

export function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function validateSessionDisplayName(displayName: string): void {
  if (
    typeof displayName !== 'string' ||
    displayName.length > SESSION_TITLE_MAX_LENGTH
  ) {
    throw new InvalidSessionMetadataError(
      'displayName',
      `must be a string of at most ${SESSION_TITLE_MAX_LENGTH} characters`,
    );
  }
  if (hasControlCharacter(displayName)) {
    throw new InvalidSessionMetadataError(
      'displayName',
      'must not contain control characters',
    );
  }
  if (displayName.trim() === '') {
    throw new InvalidSessionMetadataError('displayName', 'must not be empty');
  }
}

function isValidPrUrl(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    url.length <= SESSION_PR_URL_MAX_LENGTH &&
    /^https?:\/\//i.test(url) &&
    !hasControlCharacter(url)
  );
}

export function validateSessionMetadataPrUpdate(
  metadata: SessionMetadataUpdate,
): void {
  if (metadata.pr !== undefined && metadata.unbindPr !== undefined) {
    throw new InvalidSessionMetadataError(
      'unbindPr',
      'cannot be combined with `pr`',
    );
  }
  if (metadata.pr !== undefined) {
    const pr = metadata.pr as unknown;
    if (
      pr === null ||
      typeof pr !== 'object' ||
      Array.isArray(pr) ||
      typeof (pr as SessionPrInfo).number !== 'number' ||
      !Number.isInteger((pr as SessionPrInfo).number) ||
      (pr as SessionPrInfo).number <= 0 ||
      !isValidPrUrl((pr as SessionPrInfo).url) ||
      ((pr as SessionPrInfo).state !== undefined &&
        (pr as SessionPrInfo).state !== 'open' &&
        (pr as SessionPrInfo).state !== 'merged' &&
        (pr as SessionPrInfo).state !== 'closed') ||
      ((pr as SessionPrInfo).role !== undefined &&
        !isSessionPrRole((pr as SessionPrInfo).role))
    ) {
      throw new InvalidSessionMetadataError(
        'pr',
        `must be an object with a positive integer \`number\` and an http(s) \`url\` of at most ${SESSION_PR_URL_MAX_LENGTH} characters, without control characters, an optional \`state\` that is one of \`open\`, \`merged\`, or \`closed\`, and an optional \`role\` that is one of \`review\`, \`verify\`, or \`fix\``,
      );
    }
  }
  if (metadata.unbindPr !== undefined) {
    const target = metadata.unbindPr as unknown;
    if (
      target === null ||
      typeof target !== 'object' ||
      Array.isArray(target) ||
      typeof (target as SessionPrUnbindTarget).number !== 'number' ||
      !Number.isInteger((target as SessionPrUnbindTarget).number) ||
      (target as SessionPrUnbindTarget).number <= 0 ||
      ((target as SessionPrUnbindTarget).url !== undefined &&
        !isValidPrUrl((target as SessionPrUnbindTarget).url))
    ) {
      throw new InvalidSessionMetadataError(
        'unbindPr',
        `must be an object with a positive integer \`number\` and an optional http(s) \`url\` of at most ${SESSION_PR_URL_MAX_LENGTH} characters, without control characters`,
      );
    }
  }
}

export function applySessionPrUnbind(
  existing: readonly SessionPrInfo[],
  target: SessionPrUnbindTarget,
): { next: SessionPrInfo[]; removed: SessionPrInfo | undefined } {
  const targetCanonical =
    target.url !== undefined
      ? (canonicalDependencyBindingUrl(target.url) ??
        canonicalSessionPrUrl(target.url))
      : undefined;
  const matches = (entry: SessionPrInfo): boolean =>
    entry.number === target.number &&
    (targetCanonical === undefined ||
      (canonicalDependencyBindingUrl(entry.url) ??
        canonicalSessionPrUrl(entry.url)) === targetCanonical);
  const removed = existing.find(matches);
  if (!removed) {
    return { next: [...existing], removed: undefined };
  }
  return {
    next: existing.filter((entry) => !matches(entry)),
    removed,
  };
}
