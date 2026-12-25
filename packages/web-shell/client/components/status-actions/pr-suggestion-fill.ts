/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EditorHandle } from '../../hooks/useComposerCore';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';

export interface PrSuggestionFillRecord {
  readonly owner: string;
  readonly key: string;
  readonly kind: PrSuggestionKind;
  readonly prompt: string;
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
  readonly prUrl?: string;
  readonly prHeadSha?: string;
}

export interface PrSuggestionHandledTarget {
  readonly owner: string;
  readonly key: string;
  readonly kind: PrSuggestionKind;
  readonly sessionId?: string;
  readonly prUrl?: string;
  readonly prHeadSha?: string;
}

export interface PrSuggestionFillScope {
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
}

export type PrSuggestionFillEditor = Pick<
  EditorHandle,
  'getText' | 'insertText' | 'focus' | 'isShellMode' | 'replaceTextRange'
>;

export type PrSuggestionFillPlan =
  | { readonly kind: 'reject' }
  | { readonly kind: 'focus' }
  | { readonly kind: 'append'; readonly insertText: string }
  | {
      readonly kind: 'replace';
      readonly from: number;
      readonly to: number;
      readonly insertText: string;
    };

export interface PrSuggestionFillTracker {
  fill(
    editor: PrSuggestionFillEditor | null,
    record: PrSuggestionFillRecord,
    expand?: () => void,
  ): boolean;
  syncDraft(
    text: string,
    scope: PrSuggestionFillScope | string | undefined,
    workspaceCwd?: string,
  ): void;
  prepareSubmit(
    submittedText: string,
    scope: PrSuggestionFillScope,
    draftText?: string | null,
  ): (() => void) | undefined;
  wrapQueuedCommit(
    submittedText: string,
    sessionId: string | undefined,
    workspaceCwd: string | undefined,
    draftText: string | undefined,
    commitComposerAccepted: (() => void) | undefined,
    clearEditor: () => void,
  ): (() => void) | undefined;
  subscribeHandled(
    listener: (target: PrSuggestionHandledTarget) => void,
  ): () => void;
  getLastFill(): PrSuggestionFillRecord | null;
}

const MAX_PENDING_HANDLED = 20;
export const PR_SUGGESTION_FILL_STORAGE_KEY =
  'qwen.webShell.prSuggestionFill.v1';
const PR_SUGGESTION_FILL_KINDS: ReadonlySet<string> = new Set([
  'conflict',
  'ci',
  'verify',
  'review',
  'changes',
  'behind',
  'comment',
  'handoff',
  'all',
  'analyze',
  'deep',
]);

function isStoredPrSuggestionFillRecord(
  value: unknown,
): value is PrSuggestionFillRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record['owner'] !== 'string' ||
    !record['owner'] ||
    typeof record['key'] !== 'string' ||
    !record['key'] ||
    typeof record['kind'] !== 'string' ||
    !PR_SUGGESTION_FILL_KINDS.has(record['kind']) ||
    typeof record['prompt'] !== 'string' ||
    !record['prompt'].trim()
  ) {
    return false;
  }
  return ['sessionId', 'workspaceCwd', 'prUrl', 'prHeadSha'].every((field) => {
    const entry = record[field];
    return entry === undefined || typeof entry === 'string';
  });
}

export function prSuggestionFillStorageKey(
  scope: PrSuggestionFillScope,
): string {
  return `${PR_SUGGESTION_FILL_STORAGE_KEY}:${encodeURIComponent(scope.workspaceCwd ?? '')}:${encodeURIComponent(scope.sessionId ?? '')}`;
}

function readStoredLastFill(
  scope: PrSuggestionFillScope,
): PrSuggestionFillRecord | null {
  try {
    const storage = globalThis.localStorage;
    if (!storage || typeof storage.getItem !== 'function') return null;
    const raw = storage.getItem(prSuggestionFillStorageKey(scope));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isStoredPrSuggestionFillRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredLastFill(
  record: PrSuggestionFillRecord | null,
  scope?: PrSuggestionFillScope,
): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    const targetScope = record
      ? { sessionId: record.sessionId, workspaceCwd: record.workspaceCwd }
      : scope;
    if (!targetScope) return;
    const key = prSuggestionFillStorageKey(targetScope);
    if (record) {
      if (typeof storage.setItem === 'function') {
        storage.setItem(key, JSON.stringify(record));
      }
      return;
    }
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(key);
    }
  } catch {
    // Ignore unavailable or restricted storage.
  }
}

export function planPrSuggestionFill(
  draft: string,
  shellMode: boolean,
  lastFill: PrSuggestionFillRecord | null,
  next: PrSuggestionFillRecord,
): PrSuggestionFillPlan {
  if (shellMode || /^\s*[!/]/.test(draft) || !next.prompt) {
    return { kind: 'reject' };
  }
  if (draft === next.prompt || draft.endsWith('\n' + next.prompt)) {
    return { kind: 'focus' };
  }
  if (lastFill && lastFill.owner === next.owner && lastFill.prompt.length > 0) {
    if (draft === lastFill.prompt) {
      return {
        kind: 'replace',
        from: 0,
        to: draft.length,
        insertText: next.prompt,
      };
    }
    if (draft.endsWith('\n' + lastFill.prompt)) {
      return {
        kind: 'replace',
        from: draft.length - lastFill.prompt.length,
        to: draft.length,
        insertText: next.prompt,
      };
    }
  }
  const prefix = draft && !draft.endsWith('\n') ? '\n' : '';
  return { kind: 'append', insertText: prefix + next.prompt };
}

export function matchesPrFillScope(
  record: PrSuggestionFillRecord,
  scope: PrSuggestionFillScope,
): boolean {
  if (record.sessionId !== undefined && scope.sessionId !== record.sessionId) {
    return false;
  }
  if (
    record.workspaceCwd !== undefined &&
    scope.workspaceCwd !== record.workspaceCwd
  ) {
    return false;
  }
  return true;
}

function prFillReferenceInfo(text: string): {
  numbers: number[];
  repos: string[];
} {
  const numbers: number[] = [];
  const repos: string[] = [];
  const pushNumber = (value: string | undefined) => {
    if (value) numbers.push(Number(value));
  };
  for (const m of text.matchAll(/\bpull\/(\d+)/g)) pushNumber(m[1]);
  for (const m of text.matchAll(/\b(?:pulls|merge_requests)\/(\d+)/g)) {
    pushNumber(m[1]);
  }
  for (const m of text.matchAll(/#(\d+)/g)) pushNumber(m[1]);
  for (const m of text.matchAll(/\bPR\s*#?(\d+)|\bPR-(\d+)/gi)) {
    pushNumber(m[1] ?? m[2]);
  }
  for (const m of text.matchAll(
    /\b(?:pull|merge)\s{1,16}request\s{0,16}#?(\d+)/gi,
  )) {
    pushNumber(m[1]);
  }
  for (const m of text.matchAll(
    /(?:https?:\/\/)?(?:www\.)?[^\s/]{1,255}\/([^\s/]{1,255})\/([^\s/]{1,255})\/pull\/\d+/gi,
  )) {
    repos.push(`${m[1]}/${m[2]}`.toLowerCase());
  }
  for (const m of text.matchAll(
    /([\w.-]{1,255})\/([\w.-]{1,255})\/pull\/\d+/g,
  )) {
    repos.push(`${m[1]}/${m[2]}`.toLowerCase());
  }
  for (const m of text.matchAll(/([\w.-]{1,255})\/([\w.-]{1,255})#\d+/g)) {
    repos.push(`${m[1]}/${m[2]}`.toLowerCase());
  }
  return { numbers, repos };
}

function mentionsPrUrl(text: string, url: string): boolean {
  const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Boundary-anchor so /pull/123 is not mistaken for a mention of /pull/1234.
  return new RegExp(`${escaped}(?!\\d)`).test(text);
}

export function isDerivedFromPrSuggestionFill(
  submittedText: string,
  record: PrSuggestionFillRecord,
): boolean {
  const trimmed = submittedText.trim();
  if (!trimmed || /^[!/]/.test(trimmed)) return false;
  if (!record.prompt.trim()) return false;
  // A very large paste is not a derived fill; avoid scanning it with regexes.
  if (submittedText.length > 50_000) {
    return submittedText.includes(record.prompt);
  }
  if (record.prUrl) {
    const recordMatch = /([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(record.prUrl);
    const recordNumber = recordMatch ? Number(recordMatch[3]) : NaN;
    const recordRepo = recordMatch
      ? `${recordMatch[1]}/${recordMatch[2]}`.toLowerCase()
      : undefined;
    const { numbers, repos } = prFillReferenceInfo(submittedText);
    const otherRepo =
      recordRepo !== undefined && repos.some((repo) => repo !== recordRepo);
    const mentionsRecord =
      mentionsPrUrl(submittedText, record.prUrl) ||
      (numbers.includes(recordNumber) && !otherRepo);
    const mentionsOther = otherRepo || numbers.some((n) => n !== recordNumber);
    // The draft is about a different PR only when it references another PR
    // without still referencing the filled one (intact prompt or kept URL).
    if (mentionsOther && !mentionsRecord) return false;
  }
  if (submittedText.includes(record.prompt)) return true;
  const promptLines = record.prompt
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    record.prUrl &&
    mentionsPrUrl(submittedText, record.prUrl) &&
    promptLines.some((line) => submittedText.includes(line))
  ) {
    return true;
  }
  if (promptLines.length < 2) return false;
  const matchedLines = promptLines.filter((line) =>
    submittedText.includes(line),
  );
  return matchedLines.length >= Math.max(2, Math.ceil(promptLines.length / 2));
}

export interface PrSuggestionWorkspaceTrustInput {
  readonly activeWorkspaceCwd?: string;
  readonly lockedWorkspaceCwd?: string;
  readonly lockedWorkspaceTrusted?: boolean;
  readonly workspaceCatalogAdvertised: boolean;
  readonly workspaces: ReadonlyArray<{
    readonly cwd: string;
    readonly trusted?: boolean;
  }>;
  readonly fallbackWorkspaceCwd?: string;
}

export function isTrustedPrSuggestionWorkspace({
  activeWorkspaceCwd,
  lockedWorkspaceCwd,
  lockedWorkspaceTrusted,
  workspaceCatalogAdvertised,
  workspaces,
  fallbackWorkspaceCwd,
}: PrSuggestionWorkspaceTrustInput): boolean {
  if (!activeWorkspaceCwd) return false;
  if (lockedWorkspaceCwd && activeWorkspaceCwd !== lockedWorkspaceCwd) {
    return false;
  }
  if (lockedWorkspaceTrusted === false) return false;
  if (workspaceCatalogAdvertised) {
    return workspaces.some(
      (entry) => entry.cwd === activeWorkspaceCwd && entry.trusted === true,
    );
  }
  return activeWorkspaceCwd === fallbackWorkspaceCwd;
}

export interface PrSuggestionFillHostHooks {
  readonly tracker: PrSuggestionFillTracker;
  syncDraft(text: string): void;
  prepare(
    promptText: string,
    scope: PrSuggestionFillScope,
    metadata?: { readonly draftText?: string },
  ): (() => void) | undefined;
  wrapQueue(
    text: string,
    metadata: { readonly draftText?: string } | undefined,
    commitComposerAccepted: (() => void) | undefined,
  ): (() => void) | undefined;
}

export function createPrSuggestionFillHost(
  connectionRef: { readonly current: { readonly sessionId?: string } },
  getWorkspaceCwd: () => string | undefined,
  editorRef: { readonly current: { clear(): void } | null },
): PrSuggestionFillHostHooks {
  const tracker = createPrSuggestionFillTracker();
  const getScope = (): PrSuggestionFillScope => ({
    sessionId: connectionRef.current.sessionId,
    workspaceCwd: getWorkspaceCwd(),
  });
  return {
    tracker,
    syncDraft(text) {
      tracker.syncDraft(text, getScope());
    },
    prepare(promptText, scope, metadata) {
      return metadata?.draftText !== undefined
        ? tracker.prepareSubmit(promptText, scope)
        : undefined;
    },
    wrapQueue(text, metadata, commitComposerAccepted) {
      const scope = getScope();
      return tracker.wrapQueuedCommit(
        text,
        scope.sessionId,
        scope.workspaceCwd,
        metadata?.draftText,
        commitComposerAccepted,
        () => editorRef.current?.clear(),
      );
    },
  };
}

export function createPrSuggestionFillTracker(): PrSuggestionFillTracker {
  let lastFill: PrSuggestionFillRecord | null = null;
  const handledListeners = new Set<
    (target: PrSuggestionHandledTarget) => void
  >();
  let pendingHandled: PrSuggestionHandledTarget[] = [];

  return {
    fill(editor, record, expand) {
      if (!editor || editor.isShellMode()) return false;
      const draft = editor.getText();
      const scopedLastFill =
        lastFill && matchesPrFillScope(lastFill, record)
          ? lastFill
          : readStoredLastFill(record);
      const plan = planPrSuggestionFill(draft, false, scopedLastFill, record);
      if (plan.kind === 'reject') return false;
      expand?.();
      if (plan.kind === 'focus') {
        editor.focus();
      } else if (plan.kind === 'replace') {
        if (editor.replaceTextRange) {
          editor.replaceTextRange(plan.from, plan.to, plan.insertText);
        } else {
          editor.insertText(
            draft.slice(0, plan.from) + plan.insertText + draft.slice(plan.to),
            { mode: 'replace' },
          );
        }
      } else {
        editor.insertText(plan.insertText, { position: 'end' });
      }
      lastFill = record;
      writeStoredLastFill(lastFill);
      return true;
    },

    syncDraft(text, scopeOrSessionId, workspaceCwd) {
      if (text.trim() !== '') return;
      const scope: PrSuggestionFillScope =
        scopeOrSessionId !== null && typeof scopeOrSessionId === 'object'
          ? scopeOrSessionId
          : { sessionId: scopeOrSessionId, workspaceCwd };
      writeStoredLastFill(null, scope);
      if (lastFill && matchesPrFillScope(lastFill, scope)) {
        lastFill = null;
      }
    },

    prepareSubmit(submittedText, scope, draftText) {
      if (draftText === null) return undefined;
      const record =
        lastFill && matchesPrFillScope(lastFill, scope)
          ? lastFill
          : readStoredLastFill(scope);
      if (!record || !matchesPrFillScope(record, scope)) return undefined;
      if (!isDerivedFromPrSuggestionFill(submittedText, record)) {
        return undefined;
      }
      const target: PrSuggestionHandledTarget = {
        owner: record.owner,
        key: record.key,
        kind: record.kind,
        ...(record.sessionId !== undefined
          ? { sessionId: record.sessionId }
          : {}),
        ...(record.prUrl !== undefined ? { prUrl: record.prUrl } : {}),
        ...(record.prHeadSha !== undefined
          ? { prHeadSha: record.prHeadSha }
          : {}),
      };
      let committed = false;
      return () => {
        if (committed) return;
        committed = true;
        writeStoredLastFill(null, record);
        if (
          lastFill &&
          matchesPrFillScope(lastFill, scope) &&
          lastFill.owner === target.owner &&
          lastFill.key === target.key
        ) {
          lastFill = null;
        }
        if (handledListeners.size > 0) {
          for (const listener of handledListeners) {
            listener(target);
          }
          return;
        }
        pendingHandled.push(target);
        if (pendingHandled.length > MAX_PENDING_HANDLED) {
          pendingHandled = pendingHandled.slice(-MAX_PENDING_HANDLED);
        }
      };
    },

    wrapQueuedCommit(
      submittedText,
      sessionId,
      workspaceCwd,
      draftText,
      commitComposerAccepted,
      clearEditor,
    ) {
      if (draftText === undefined) return commitComposerAccepted;
      const commitFill = this.prepareSubmit(submittedText, {
        sessionId,
        workspaceCwd,
      });
      if (!commitFill) return commitComposerAccepted;
      return () => {
        commitFill();
        if (commitComposerAccepted) commitComposerAccepted();
        else clearEditor();
      };
    },

    subscribeHandled(listener) {
      handledListeners.add(listener);
      if (pendingHandled.length > 0) {
        const queued = pendingHandled;
        pendingHandled = [];
        for (const target of queued) {
          listener(target);
        }
      }
      return () => {
        handledListeners.delete(listener);
      };
    },

    getLastFill() {
      return lastFill;
    },
  };
}
