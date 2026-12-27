import {
  type ComposerReferenceDraft,
  type InlineTagPlacement,
  hoistInlineDraftReferences,
  isValidComposerTag,
} from '../utils/composerTag';
import { findComposerDraftSession } from './composer-draft-session';

const SESSION_DRAFT_STORAGE_PREFIX = 'qwen-web-shell-session-draft:';
const PENDING_TASK_DRAFT_STORAGE_PREFIX = 'qwen-web-shell-pending-task-draft:';
const REFERENCE_DRAFT_PREFIX = '\0qwen-file-draft:1:';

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

export type StoredComposerReferenceDraft = ComposerReferenceDraft & {
  customInlineRanges?: Array<Pick<InlineTagPlacement, 'start' | 'end'>>;
};

export function loadComposerDraftData(
  storageKey: string | undefined,
  moveInlineToTop = false,
): StoredComposerReferenceDraft | null {
  if (!storageKey) return null;
  const shared = findComposerDraftSession(storageKey)?.content;
  if (shared)
    return moveInlineToTop ? hoistInlineDraftReferences(shared) : shared;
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
        const draft: StoredComposerReferenceDraft = {
          ...saved,
          inlineTags: saved.inlineTags.filter(
            ({ tag }: InlineTagPlacement) => tag.kind === 'file',
          ),
        };
        return moveInlineToTop ? hoistInlineDraftReferences(draft) : draft;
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
          (references.customInlineRanges ||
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
