import type { ChangeDesc } from '@codemirror/state';
import type { WebShellComposerTag } from '../customization';
import {
  type ComposerReferenceDraft,
  type InlineTagPlacement,
  hoistInlineDraftReferences,
  isValidComposerTag,
} from '../utils/composerTag';
import { hasCodexReference, normalizeDraftTags } from './composer-codex-tags';
import { findComposerDraftSession } from './composer-draft-session';

const SESSION_DRAFT_STORAGE_PREFIX = 'qwen-web-shell-session-draft:';
const PENDING_TASK_DRAFT_STORAGE_PREFIX = 'qwen-web-shell-pending-task-draft:';
export const REFERENCE_DRAFT_PREFIX = '\0qwen-file-draft:1:';

export function getComposerDraftStorageKey(
  sessionId: string | undefined,
  workspaceCwd: string | undefined,
): string | undefined {
  if (sessionId) {
    return `${SESSION_DRAFT_STORAGE_PREFIX}${encodeURIComponent(sessionId)}`;
  }
  if (workspaceCwd) {
    return `${PENDING_TASK_DRAFT_STORAGE_PREFIX}${encodeURIComponent(workspaceCwd)}`;
  }
  return undefined;
}

type DraftReferenceRange = Pick<InlineTagPlacement, 'start' | 'end'>;

export interface PendingComposerDraftReferences {
  draft: StoredComposerReferenceDraft;
  changes?: ChangeDesc;
}

export type StoredComposerReferenceDraft = ComposerReferenceDraft & {
  customInlineRanges?: DraftReferenceRange[];
};

export function mapPendingDraftRange<T extends DraftReferenceRange>(
  range: T,
  pending: PendingComposerDraftReferences,
  text: string,
): T[] {
  if (
    !Number.isInteger(range?.start) ||
    !Number.isInteger(range?.end) ||
    range.start < 0 ||
    range.end <= range.start ||
    range.end > pending.draft.text.length
  ) {
    return [];
  }
  const changes = pending.changes;
  if (!changes) return [range];
  const start = changes.mapPos(range.start, 1);
  const end = changes.mapPos(range.end, -1);
  return end > start &&
    text.slice(start, end) === pending.draft.text.slice(range.start, range.end)
    ? [{ ...range, start, end }]
    : [];
}

export function restorableDraftTags(
  draft: ComposerReferenceDraft,
  persistFileReferences: boolean,
): WebShellComposerTag[] {
  if (hasCodexReference(draft)) return draft.tags;
  // Without persistFileReferences only quote chips round-trip the draft:
  // file references are never stored in it.
  return persistFileReferences
    ? draft.tags.filter((tag) => tag.kind === 'file' || tag.kind === 'quote')
    : draft.tags.filter((tag) => tag.kind === 'quote');
}

export function loadComposerDraftData(
  storageKey: string | undefined,
  moveInlineToTop = false,
  persistFileReferences = false,
): StoredComposerReferenceDraft | null {
  if (!storageKey) return null;
  const tune = (draft: StoredComposerReferenceDraft) =>
    moveInlineToTop
      ? hoistInlineDraftReferences(
          draft,
          persistFileReferences || hasCodexReference(draft),
          hasCodexReference(draft),
        )
      : draft;
  const shared = findComposerDraftSession(storageKey)?.content;
  if (shared) return tune(shared);
  try {
    const text = localStorage.getItem(storageKey);
    if (text === null) return null;
    if (text.startsWith(REFERENCE_DRAFT_PREFIX)) {
      const saved = JSON.parse(text.slice(REFERENCE_DRAFT_PREFIX.length));
      if (
        typeof saved.text === 'string' &&
        Array.isArray(saved.inlineTags) &&
        saved.inlineTags.every(
          (placement: InlineTagPlacement) =>
            placement &&
            Number.isInteger(placement.start) &&
            Number.isInteger(placement.end) &&
            isValidComposerTag(placement.tag),
        ) &&
        Array.isArray(saved.tags) &&
        saved.tags.every(isValidComposerTag)
      ) {
        return tune({
          ...saved,
          ...normalizeDraftTags(
            {
              inlineTags: saved.inlineTags as InlineTagPlacement[],
              tags: saved.tags as WebShellComposerTag[],
            },
            persistFileReferences,
          ),
        });
      }
      return null;
    }
    return { text, inlineTags: [], tags: [] };
  } catch {
    return null;
  }
}

export function loadComposerDraft(
  storageKey: string | undefined,
): string | null {
  return loadComposerDraftData(storageKey)?.text ?? null;
}

export function saveComposerDraft(
  storageKey: string | undefined,
  text: string,
  references?: Omit<StoredComposerReferenceDraft, 'text'>,
): void {
  if (!storageKey) return;
  try {
    if (
      references &&
      (references.inlineTags.length ||
        references.tags.length ||
        (text &&
          (references.previewValueIndices?.length ||
            references.customInlineRanges ||
            references.suppressSessionSuggestion)))
    ) {
      localStorage.setItem(
        storageKey,
        REFERENCE_DRAFT_PREFIX + JSON.stringify({ text, ...references }),
      );
    } else if (text) {
      localStorage.setItem(storageKey, text);
    } else {
      localStorage.removeItem(storageKey);
    }
  } catch {
    // Ignore storage failures in private browsing or restricted contexts.
  }
}
