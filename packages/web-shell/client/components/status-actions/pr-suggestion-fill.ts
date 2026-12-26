/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EditorHandle } from '../../hooks/useComposerCore';
import type { PrSuggestionKind } from '../../utils/pr-suggestions';
import type { RenderedPrActionPrompt } from './pr-prompt-templates';

export interface PrSuggestionFillRecord extends RenderedPrActionPrompt {
  readonly owner: string;
  readonly key: string;
  readonly kind: PrSuggestionKind;
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
  readonly prUrl?: string;
  readonly prHeadSha?: string;
  readonly draftBefore?: string;
}

export interface PrSuggestionHandledTarget {
  readonly owner: string;
  readonly key: string;
  readonly kind: PrSuggestionKind;
  readonly sessionId?: string;
  readonly workspaceCwd?: string;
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
  trackDetails(record: PrSuggestionFillRecord, submittedText: string): void;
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
    !record['prompt'].trim() ||
    (record['prNumberOffset'] !== undefined &&
      !Number.isSafeInteger(record['prNumberOffset']))
  ) {
    return false;
  }
  return [
    'sessionId',
    'workspaceCwd',
    'prUrl',
    'prHeadSha',
    'draftBefore',
  ].every((field) => {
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

const fillDraftBefore = new WeakMap<PrSuggestionFillRecord, string>();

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
        const prior = fillDraftBefore.get(record) ?? record.draftBefore;
        storage.setItem(
          key,
          JSON.stringify(
            prior !== undefined ? { ...record, draftBefore: prior } : record,
          ),
        );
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

function sameFillRecord(
  a: PrSuggestionFillRecord | null | undefined,
  b: PrSuggestionFillRecord,
): boolean {
  return Boolean(
    a &&
      a.owner === b.owner &&
      a.key === b.key &&
      a.kind === b.kind &&
      a.prompt === b.prompt &&
      a.prNumberOffset === b.prNumberOffset &&
      a.sessionId === b.sessionId &&
      a.workspaceCwd === b.workspaceCwd &&
      a.prUrl === b.prUrl &&
      a.prHeadSha === b.prHeadSha,
  );
}

function normalizePrBase(base: string): string {
  return base
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

function prFillExplicitIds(text: string): string[] {
  const ids: string[] = [];
  const re =
    /((?:https?:\/\/)?(?:www\.)?[A-Za-z0-9][^\s/]{0,254}\/[^\s/]{1,255}\/[^\s/]{1,255})\/(?:pull|pulls|merge_requests)\/(\d+)/gi;
  for (const m of text.matchAll(re)) {
    ids.push(`${normalizePrBase(m[1])}#${Number(m[2])}`);
  }
  return ids;
}

function prFillShorthandInfo(text: string): {
  repoRefs: Array<{ repo: string; number: number }>;
  bareNumbers: number[];
} {
  const repoRefs: Array<{ repo: string; number: number }> = [];
  const coveredPull = new Set<number>();
  for (const m of text.matchAll(
    /([\w.-]{1,255})\/([\w.-]{1,255})\/(?:pull|pulls|merge_requests)\/(\d+)/g,
  )) {
    repoRefs.push({
      repo: `${m[1]}/${m[2]}`.toLowerCase(),
      number: Number(m[3]),
    });
    coveredPull.add(m.index + m[1].length + m[2].length + 2);
  }
  for (const m of text.matchAll(
    /([\w.-]{1,255})\/([\w.-]{1,255})[ \t]*#[ \t]*(\d+)/g,
  )) {
    repoRefs.push({
      repo: `${m[1]}/${m[2]}`.toLowerCase(),
      number: Number(m[3]),
    });
  }
  const bareNumbers: number[] = [];
  for (const m of text.matchAll(/\b(?:pull|pulls|merge_requests)\/(\d+)/g)) {
    // Skip only when a repo-qualified parser above handled this exact pull/N.
    if (coveredPull.has(m.index)) continue;
    bareNumbers.push(Number(m[1]));
  }
  const otherRe =
    /\bPR\s*#?(\d+)|\bPR-(\d+)|\b(?:pull|merge)\s{1,16}request\s{0,16}#?(\d+)/gi;
  for (const m of text.matchAll(otherRe)) {
    bareNumbers.push(Number(m[1] ?? m[2] ?? m[3]));
  }
  return { repoRefs, bareNumbers };
}

function mentionsPrUrl(text: string, url: string): boolean {
  const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Boundary-anchor so /pull/123 is not mistaken for a mention of /pull/1234.
  return new RegExp(`${escaped}(?!\\d)`).test(text);
}

function nonEmptyLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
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
  const promptLines = nonEmptyLines(record.prompt);
  if (record.prUrl) {
    const recordMatch = /\/pull\/(\d+)/.exec(record.prUrl);
    const recordNumber = recordMatch ? Number(recordMatch[1]) : NaN;
    const recordBase = normalizePrBase(
      recordMatch ? record.prUrl.slice(0, recordMatch.index) : record.prUrl,
    );
    const recordId = `${recordBase}#${recordNumber}`;
    const explicitIds = prFillExplicitIds(submittedText);
    let mentionsRecord =
      explicitIds.includes(recordId) ||
      mentionsPrUrl(submittedText, record.prUrl);
    let mentionsOther = false;
    if (explicitIds.length > 0) {
      // Explicit links compare host, repository and number together.
      mentionsOther = explicitIds.some((id) => id !== recordId);
    } else {
      // Repo-qualified shorthands compare repo and number; bare shorthands
      // compare number only. Plain #N is only vetoed in the PR target position.
      const recordOwnerRepo = recordBase.split('/').slice(-2).join('/');
      const { repoRefs, bareNumbers } = prFillShorthandInfo(submittedText);
      for (const ref of repoRefs) {
        if (ref.repo === recordOwnerRepo && ref.number === recordNumber) {
          mentionsRecord = true;
        } else {
          mentionsOther = true;
        }
      }
      mentionsRecord = mentionsRecord || bareNumbers.includes(recordNumber);
      mentionsOther =
        mentionsOther || bareNumbers.some((n) => n !== recordNumber);
    }
    // Replacing the target line inside the inserted suggestion with a
    // different PR number retargets the prompt. Align the contiguous prompt
    // block by positional score so pre-existing draft lines neither shift the
    // offset nor supply candidate lines themselves.
    let targetOffset = record.prompt.indexOf(record.prUrl);
    if (targetOffset < 0) {
      // Prefer the rendered %pr% over an unrelated occurrence of the same
      // number. Older persisted fills have only the rendered text.
      targetOffset =
        record.prNumberOffset ?? record.prompt.indexOf(`#${recordNumber}`);
    }
    if (targetOffset < 0) {
      targetOffset = record.prompt.search(
        new RegExp(`(?<!\\d)${recordNumber}(?!\\d)`),
      );
    }
    const before = record.prompt.slice(0, Math.max(0, targetOffset));
    const lineStart = before.lastIndexOf('\n') + 1;
    const targetIdx =
      targetOffset < 0 ? -1 : nonEmptyLines(before.slice(0, lineStart)).length;
    const prefix = before.slice(lineStart).trim();
    const subLines = nonEmptyLines(submittedText);
    let delta = 0;
    let bestScore = -1;
    for (let start = 0; start < subLines.length; start++) {
      let score = 0;
      for (
        let i = 0;
        i < promptLines.length && start + i < subLines.length;
        i++
      ) {
        if (subLines[start + i] === promptLines[i]) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        delta = start;
      }
    }
    const alignedTargetLine =
      targetIdx >= 0 ? subLines[targetIdx + delta] : undefined;
    const candidates: Array<{ line: string; aligned: boolean }> = [];
    if (alignedTargetLine) {
      candidates.push({ line: alignedTargetLine, aligned: true });
    }
    const windowStart = Math.max(0, delta);
    const windowEnd = Math.min(subLines.length, delta + promptLines.length);
    for (let w = windowStart; w < windowEnd; w++) {
      const line = subLines[w]!;
      if (prefix && line.includes(prefix) && w !== targetIdx + delta) {
        candidates.push({ line, aligned: false });
      }
    }
    if (explicitIds.length === 0) {
      let candidateMatch = false;
      let candidateMismatch = false;
      for (const { line, aligned } of candidates) {
        if (mentionsPrUrl(line, record.prUrl!)) continue;
        let num: number | undefined;
        const pos = line.indexOf(prefix);
        if (pos >= 0) {
          const m = /^\s*#?\s*(\d+)/.exec(line.slice(pos + prefix.length));
          if (m) num = Number(m[1]);
        }
        if (num === undefined) {
          if (aligned) {
            const nums = line.match(/\d+/g);
            if (nums?.length) num = Number(nums[nums.length - 1]);
          } else {
            const first = /#(\d+)|\bpull\/(\d+)/.exec(line);
            if (first) num = Number(first[1] ?? first[2]);
          }
        }
        if (num === recordNumber) candidateMatch = true;
        else if (num !== undefined) candidateMismatch = true;
      }
      if (candidateMismatch) mentionsOther = true;
      if (candidateMatch && !mentionsOther) mentionsRecord = true;
      if (!mentionsRecord && !mentionsOther) {
        const draftBefore = record.draftBefore ?? fillDraftBefore.get(record);
        const priorLines =
          draftBefore !== undefined
            ? new Set(nonEmptyLines(draftBefore))
            : undefined;
        const scanStart = priorLines ? 0 : Math.max(0, windowStart - 1);
        const scanEnd = priorLines
          ? subLines.length
          : Math.min(subLines.length, windowEnd + 1);
        for (let w = scanStart; w < scanEnd; w++) {
          const line = subLines[w]!;
          if (priorLines?.has(line)) continue;
          if ((line.match(/#\s*\d+/g) ?? []).length !== 1) continue;
          const hm = /#\s*(\d+)/.exec(line)!;
          const endHash = hm.index + hm[0].length === line.length;
          if (
            Number(hm[1]) !== recordNumber &&
            (hm.index === 0 || (endHash && hm.index <= 12))
          ) {
            mentionsOther = true;
            break;
          }
        }
      }
    }
    // The draft is about a different PR only when it references another PR
    // without still referencing the filled one (intact prompt or kept URL).
    if (mentionsOther && !mentionsRecord) return false;
  }
  if (submittedText.includes(record.prompt)) return true;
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
  ): (() => void) | undefined;
  prepareQueue(text: string): (() => void) | undefined;
}

export function createPrSuggestionFillHost(
  connectionRef: { readonly current: { readonly sessionId?: string } },
  getWorkspaceCwd: () => string | undefined,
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
    prepare(promptText, scope) {
      return tracker.prepareSubmit(promptText, scope);
    },
    prepareQueue(text) {
      return tracker.prepareSubmit(text, getScope());
    },
  };
}

function detailsSubmitKey(
  scope: PrSuggestionFillScope,
  submittedText: string,
): string {
  return JSON.stringify([
    scope.workspaceCwd ?? '',
    scope.sessionId ?? '',
    submittedText,
  ]);
}

export function createPrSuggestionFillTracker(): PrSuggestionFillTracker {
  let lastFill: PrSuggestionFillRecord | null = null;
  const detailsSubmits = new Map<string, PrSuggestionFillRecord>();
  const handledListeners = new Set<
    (target: PrSuggestionHandledTarget) => void
  >();
  let pendingHandled: PrSuggestionHandledTarget[] = [];

  const makeAdmissionCommit = (
    record: PrSuggestionFillRecord,
    cleanup?: () => void,
  ) => {
    const target: PrSuggestionHandledTarget = {
      owner: record.owner,
      key: record.key,
      kind: record.kind,
      ...(record.sessionId !== undefined
        ? { sessionId: record.sessionId }
        : {}),
      ...(record.workspaceCwd !== undefined
        ? { workspaceCwd: record.workspaceCwd }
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
      cleanup?.();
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
  };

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
      fillDraftBefore.set(record, draft.slice(0, 20_000));
      writeStoredLastFill(lastFill);
      return true;
    },

    trackDetails(record, submittedText) {
      // Bounded and separate from composer lastFill: handleSubmit consumes it
      // at submit time and fires the commit only at daemon admission.
      const key = detailsSubmitKey(record, submittedText);
      detailsSubmits.delete(key);
      detailsSubmits.set(key, { ...record, draftBefore: '' });
      while (detailsSubmits.size > 32) {
        const oldest = detailsSubmits.keys().next().value;
        if (oldest === undefined) break;
        detailsSubmits.delete(oldest);
      }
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
      if (scope.sessionId !== undefined && scope.workspaceCwd !== undefined) {
        const key = detailsSubmitKey(scope, submittedText);
        const detailsRecord = detailsSubmits.get(key);
        if (detailsRecord) {
          detailsSubmits.delete(key);
          return isDerivedFromPrSuggestionFill(submittedText, detailsRecord)
            ? makeAdmissionCommit(detailsRecord)
            : undefined;
        }
      }
      const record =
        lastFill && matchesPrFillScope(lastFill, scope)
          ? lastFill
          : readStoredLastFill(scope);
      if (!record || !matchesPrFillScope(record, scope)) return undefined;
      if (!isDerivedFromPrSuggestionFill(submittedText, record)) {
        return undefined;
      }
      const recordScope: PrSuggestionFillScope = {
        sessionId: record.sessionId,
        workspaceCwd: record.workspaceCwd,
      };
      return makeAdmissionCommit(record, () => {
        if (sameFillRecord(readStoredLastFill(recordScope), record)) {
          writeStoredLastFill(null, recordScope);
        }
        if (sameFillRecord(lastFill, record)) {
          lastFill = null;
        }
      });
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
