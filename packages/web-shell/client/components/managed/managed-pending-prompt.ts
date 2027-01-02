import type { WebShellComposerTag } from '../../customization';
import type { InlineTagPlacement } from '../../utils/composerTag';
import { TABLE_PREVIEW_PREFIX } from '../../utils/table-preview';
import {
  parseReplyQuotesFromMessage,
  type ReplyQuote,
} from '../../utils/reply-quote';
import type { ManagedInputBlock } from './managed-agent-provider';
import { isManagedInput } from './managed-input';
import type { ComposerSubmitMetadata } from '../../hooks/composer-submission';
import { hasManagedAsset } from './managed-turn-retry';

export function pendingAsset(prompt?: PendingPrompt) {
  return prompt && hasManagedAsset(prompt.text, prompt.assetReference);
}

export function pendingDraft(prompt: PendingPrompt) {
  return pendingAsset(prompt) || prompt.snapshots?.length
    ? (prompt.draftText ?? '')
    : prompt.text;
}

interface ManagedSnapshot {
  start: number;
  end: number;
  id: string;
  value: string;
}

function isManagedSnapshot(
  value: unknown,
  text: string,
): value is ManagedSnapshot {
  if (!value || typeof value !== 'object') return false;
  const { start, end, id, value: label } = value as ManagedSnapshot;
  return (
    Number.isInteger(start) &&
    Number.isInteger(end) &&
    start >= 0 &&
    end > start &&
    end <= text.length &&
    typeof id === 'string' &&
    id.startsWith('table-selection:') &&
    typeof label === 'string' &&
    !text.slice(start, end).includes('\n') &&
    text.slice(start, end).startsWith(TABLE_PREVIEW_PREFIX)
  );
}

export function managedSnapshots(
  text: string,
  metadata?: ComposerSubmitMetadata,
) {
  const snapshots = metadata?.inputAnnotations?.flatMap(
    ({ start, end, reference }) => {
      const { id, value, kind } = reference;
      const snapshot = { start, end, id, value };
      return kind === 'table-selection' &&
        isManagedSnapshot(snapshot, text) &&
        metadata.draftTags?.some(
          (tag) =>
            tag.id === id &&
            tag.kind === kind &&
            tag.serialized === text.slice(start, end),
        )
        ? [snapshot]
        : [];
    },
  );
  return snapshots?.length ? snapshots : undefined;
}

export interface PendingPrompt {
  idempotencyKey: string;
  outcomeUnknown?: boolean;
  assetReference?: boolean;
  snapshots?: ManagedSnapshot[];
  text: string;
  draftText?: string;
  draftTags?: readonly WebShellComposerTag[];
  draftInlineTags?: readonly WebShellComposerTag[];
  draftInlineTagPlacements?: readonly InlineTagPlacement[];
  draftQuotes?: readonly ReplyQuote[];
  draftDirectFileCount?: number;
  draftFromComposer?: boolean;
  retryTurn?: boolean;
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
  draftHasInput?: boolean;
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
  | 'draftFromComposer'
  | 'retryTurn'
> {
  const tags = (metadataTags ?? current.draftTags)?.filter(
    (tag) => tag.kind !== 'data-asset' && tag.kind !== 'table-selection',
  );
  const hasCurrentDraft =
    current.draftHasInput === true ||
    Boolean(current.draftText?.trim()) ||
    current.draftQuotes.length > 0 ||
    current.draftDirectFileCount > 0 ||
    Boolean(current.draftInlineTags?.length) ||
    Boolean(current.draftInlineTagPlacements?.length) ||
    Boolean(tags?.length);
  if (retrySource && !hasCurrentDraft) {
    const parsed = parseReplyQuotesFromMessage(submittedText);
    return {
      draftText: parsed.body,
      draftQuotes: [...parsed.quotes],
      draftDirectFileCount: 0,
      retryTurn: true,
    };
  }
  return {
    draftText: current.draftText,
    draftQuotes: [...current.draftQuotes],
    draftDirectFileCount: current.draftDirectFileCount,
    ...(retrySource ? { draftFromComposer: true, retryTurn: true } : {}),
    ...(tags?.length ? { draftTags: [...tags] } : {}),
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
      (pending['outcomeUnknown'] !== undefined &&
        typeof pending['outcomeUnknown'] !== 'boolean') ||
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
          pending['draftDirectFileCount'] < 0)) ||
      (pending['draftFromComposer'] !== undefined &&
        typeof pending['draftFromComposer'] !== 'boolean') ||
      (pending['retryTurn'] !== undefined &&
        typeof pending['retryTurn'] !== 'boolean')
    )
      return undefined;
    const text = pending['text'];
    if (
      pending['snapshots'] !== undefined &&
      (!Array.isArray(pending['snapshots']) ||
        !pending['snapshots'].every((item) => isManagedSnapshot(item, text)))
    )
      return undefined;
    return value as PendingPrompt;
  } catch {
    return undefined;
  }
}
