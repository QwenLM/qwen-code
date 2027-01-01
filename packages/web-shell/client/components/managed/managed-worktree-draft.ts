/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { loadComposerDraft } from '../../hooks/composer-draft-storage';

function stamp(scope: string, value: string) {
  return bytesToHex(sha256(JSON.stringify([scope, value])));
}

function relativeDirectory(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/^(?:\/|[a-z]:)|[\\\p{Cc}]/iu.test(value) &&
    !value.split('/').includes('..')
  );
}

export function saveWorktreeDraft(
  key: string | undefined,
  source: string,
  cwdRelative: string,
  text?: string,
) {
  if (!key) return;
  try {
    if (!text) sessionStorage.removeItem(`${key}:worktree`);
    else {
      sessionStorage.setItem(
        `${key}:worktree`,
        JSON.stringify({
          cwdRelative: relativeDirectory(cwdRelative) ? cwdRelative : '',
          target: stamp(source, cwdRelative),
          draft: stamp(key, text),
        }),
      );
    }
  } catch {
    // The in-memory selection remains in force if tab storage is unavailable.
  }
}

export function hasWorktreeDraft(key: string | undefined) {
  try {
    return Boolean(key && sessionStorage.getItem(`${key}:worktree`));
  } catch {
    return false;
  }
}

// undefined: no matching draft; null: its target could not be verified.
export function readWorktreeDraft(
  key: string | undefined,
  source: string,
): string | null | undefined {
  if (!key) return undefined;
  try {
    const raw = sessionStorage.getItem(`${key}:worktree`);
    if (raw === null) return undefined;
    const saved: unknown = JSON.parse(raw);
    if (
      !saved ||
      typeof saved !== 'object' ||
      !('draft' in saved) ||
      typeof saved.draft !== 'string'
    )
      return null;
    const text = loadComposerDraft(key);
    if (!text || saved.draft !== stamp(key, text)) {
      sessionStorage.removeItem(`${key}:worktree`);
      return undefined;
    }
    return 'cwdRelative' in saved &&
      relativeDirectory(saved.cwdRelative) &&
      'target' in saved &&
      saved.target === stamp(source, saved.cwdRelative)
      ? saved.cwdRelative
      : null;
  } catch {
    return null;
  }
}
