import type { WebShellComposerTag } from '../../customization';
import type { InlineTagPlacement } from '../../utils/composerTag';
import {
  parseReplyQuotesFromMessage,
  type ReplyQuote,
} from '../../utils/reply-quote';
import type { ManagedInputBlock } from './managed-agent-provider';
import { isManagedInput } from './managed-input';

export interface PendingPrompt {
  idempotencyKey: string;
  text: string;
  draftText?: string;
  draftTags?: readonly WebShellComposerTag[];
  draftInlineTags?: readonly WebShellComposerTag[];
  draftInlineTagPlacements?: readonly InlineTagPlacement[];
  draftQuotes?: readonly ReplyQuote[];
  draftDirectFileCount?: number;
  queued?: boolean;
  sessionId?: string;
  // Captured at submit time: the owner can be absent from the filtered or
  // paginated session page, so the page cannot re-derive it.
  workspaceId?: string;
  input?: ManagedInputBlock[];
}

export type PendingElsewhereAction = 'retry' | 'discard';

export interface PendingDraftSnapshotSource {
  draftText?: string;
  draftQuotes: readonly ReplyQuote[];
  draftTags?: readonly WebShellComposerTag[];
  draftInlineTags?: readonly WebShellComposerTag[];
  draftInlineTagPlacements?: readonly InlineTagPlacement[];
  draftDirectFileCount: number;
}

export function pendingDraftSnapshot(
  retrySource: boolean,
  submittedText: string,
  current: PendingDraftSnapshotSource,
  metadataTags?: readonly WebShellComposerTag[],
): Pick<
  PendingPrompt,
  | 'draftText'
  | 'draftQuotes'
  | 'draftTags'
  | 'draftInlineTags'
  | 'draftInlineTagPlacements'
  | 'draftDirectFileCount'
> {
  if (retrySource) {
    const parsed = parseReplyQuotesFromMessage(submittedText);
    return {
      draftText: parsed.body,
      draftQuotes: [...parsed.quotes],
      draftDirectFileCount: 0,
    };
  }
  return {
    draftText: current.draftText,
    draftQuotes: [...current.draftQuotes],
    draftDirectFileCount: current.draftDirectFileCount,
    ...(metadataTags?.length ? { draftTags: [...metadataTags] } : {}),
    ...(current.draftInlineTags?.length
      ? { draftInlineTags: [...current.draftInlineTags] }
      : {}),
    ...(current.draftInlineTagPlacements?.length
      ? { draftInlineTagPlacements: current.draftInlineTagPlacements }
      : {}),
  };
}

export function readPending(
  key: string,
  restored?: unknown,
): PendingPrompt | undefined {
  try {
    const value: unknown =
      restored ?? JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (typeof value !== 'object' || value === null) return undefined;
    const pending = value as Record<string, unknown>;
    if (
      typeof pending['idempotencyKey'] !== 'string' ||
      typeof pending['text'] !== 'string' ||
      (pending['queued'] !== undefined &&
        typeof pending['queued'] !== 'boolean') ||
      (pending['input'] !== undefined && !isManagedInput(pending['input']))
    )
      return undefined;
    if (
      pending['sessionId'] !== undefined &&
      typeof pending['sessionId'] !== 'string'
    )
      return undefined;
    if (
      pending['draftText'] !== undefined &&
      typeof pending['draftText'] !== 'string'
    )
      return undefined;
    if (
      pending['workspaceId'] !== undefined &&
      typeof pending['workspaceId'] !== 'string'
    )
      return undefined;
    if (
      (pending['draftTags'] !== undefined &&
        !Array.isArray(pending['draftTags'])) ||
      (pending['draftInlineTags'] !== undefined &&
        !Array.isArray(pending['draftInlineTags'])) ||
      (pending['draftInlineTagPlacements'] !== undefined &&
        !Array.isArray(pending['draftInlineTagPlacements'])) ||
      (pending['draftQuotes'] !== undefined &&
        !Array.isArray(pending['draftQuotes'])) ||
      (pending['draftDirectFileCount'] !== undefined &&
        (typeof pending['draftDirectFileCount'] !== 'number' ||
          !Number.isInteger(pending['draftDirectFileCount']) ||
          pending['draftDirectFileCount'] < 0))
    )
      return undefined;
    return value as PendingPrompt;
  } catch {
    return undefined;
  }
}
